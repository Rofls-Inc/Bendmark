namespace Bendmark.Coordinator;

internal sealed record Probe(string Title, double Rate, Guid? RunId, RunStatus? Status, StepResultDto? Step);
internal sealed record InvestigationReport(string Status, string Verdict, string Advice, Probe[] Probes);

internal sealed record Investigation(Run Baseline, StepResultDto Original, Scenario[] Checks)
{
    private const string Direct = "http://abstock:8080/";
    private const string Slow = "http://abstock-slow:8081/";
    private const string Chaos = "http://abstock-chaos:8081/";

    public static Investigation? Plan(Run run)
    {
        var target = run.Scenario.Target;
        if (run.Status != RunStatus.Completed || target?.Method != "GET" ||
            target.Url is not (Direct or Slow or Chaos) || target.Headers?.Count > 0 ||
            !string.IsNullOrEmpty(target.Body) || run.Steps.Count == 0)
            return null;

        var step = run.Steps.FirstOrDefault(s => s.Index == run.Analysis?.FailedStepIndex) ?? run.Steps[^1];
        if (step.TargetRps is < 2 or > 400 || step.RequestCount == 0 || step.SkippedCount > 0)
            return null;

        Scenario Check(string title, double rate, string url) => new()
        {
            Name = $"Диагностика {run.Id.ToString("N")[..6]} · {title}",
            Target = new Target { Method = "GET", Url = url },
            Steps = [new Step { TargetRps = rate, DurationSeconds = 5 }],
        };

        var rate = step.TargetRps;
        var checks = new List<Scenario>
        {
            Check("Повтор", rate, target.Url),
            Check("Половина нагрузки", rate / 2, target.Url),
        };
        if (target.Url != Direct)
            checks.Add(Check("Без прокси", rate, Direct));
        checks.Add(Check("Подтверждение", rate, target.Url));
        return new Investigation(run, step, checks.ToArray());
    }

    public InvestigationReport Report(Run[] runs)
    {
        var probes = Checks.Select((check, i) =>
        {
            var run = runs.ElementAtOrDefault(i);
            return new Probe(check.Name!.Split(" · ")[^1], check.Steps![0].TargetRps, run?.Id,
                run?.Status, run?.Steps.FirstOrDefault());
        }).Prepend(new Probe($"Исходная ступень {Original.Index}", Original.TargetRps,
            Baseline.Id, Baseline.Status, Original)).ToArray();
        InvestigationReport Result(string status, string verdict, string advice = "") => new(status, verdict, advice, probes);

        if (runs.Length == 0) return Result("ready", "План проверки");
        if (runs.Any(r => r.Status is RunStatus.Created or RunStatus.Running))
            return Result("running", "Проверяем гипотезы…");
        if (runs.Any(r => r.Status == RunStatus.Aborted))
            return Result("aborted", "Расследование остановлено");
        if (runs.Length != Checks.Length || runs.Any(r => r.Status != RunStatus.Completed ||
            r.AgentCount != Baseline.AgentCount || r.Steps.Count != 1 || r.Steps[0].RequestCount == 0 ||
            r.Steps[0].SkippedCount > 0))
            return Result("incomplete", "Замеры несопоставимы", "Проверьте завершение прогонов, число агентов и пропуски генератора.");

        static bool Bad(StepResultDto s) => s.LatencyMs.P99 > 500 || s.Errors.RatePercent > 1;
        var first = Bad(runs[0].Steps[0]);
        var last = Bad(runs[^1].Steps[0]);
        var lower = Bad(runs[1].Steps[0]);
        if (first != last)
            return Result("completed", "Результат неустойчив", "Повторы при одинаковой нагрузке разошлись. Проверьте фоновые процессы и повторите серию.");
        if (!first)
            return Result("completed", Bad(Original) ? "Проблема не воспроизвелась" : "На исходной нагрузке пороги не превышены",
                lower ? "На меньшей нагрузке есть отклонение. Проверьте стабильность условий." :
                "Короткие повторы не исключают редких сбоев. Проверьте исходную длительность и настройки сети.");
        if (runs.Length == 4 && !Bad(runs[2].Steps[0]))
            return Result("completed", "Есть признаки влияния прокси",
                lower ? "Даже половинная нагрузка не помогла. Проверьте задержки и разрывы на пути через прокси." :
                "Помогли и обход прокси, и снижение нагрузки. Проверьте пропускную способность этого маршрута.");
        if (!lower)
            return Result("completed", "Деградация связана с нагрузкой",
                "На половинной нагрузке пороги соблюдены. Проверьте очередь, CPU и занятость обработчиков между этими уровнями нагрузки.");
        return Result("completed", "Причина не локализована",
            "Снижение нагрузки не помогло. Сравните серверные трассировки и время ожидания зависимостей.");
    }
}

internal static class InvestigationEndpoints
{
    internal static void MapInvestigations(this WebApplication app)
    {
        var group = app.MapGroup("/runs/{id:guid}/investigation");
        group.MapGet("", (Guid id, RunStore store) =>
            store.Get(id, false) is { } baseline && Investigation.Plan(baseline) is { } plan
                ? Results.Ok(plan.Report(store.InvestigationRuns(id))) : Results.NotFound());

        group.MapPost("", (Guid id, HttpRequest request, RunStore store, RunQueue queue, AgentGroup agents) =>
        {
            if (!request.HasJsonContentType()) return Results.StatusCode(415);
            if (store.Get(id, false) is not { } baseline) return Results.NotFound();
            if (Investigation.Plan(baseline) is not { } plan || baseline.AgentCount != agents.Count)
                return Results.Problem("Нет подходящей ступени ABStock или изменилось число агентов.", statusCode: 409);
            var runs = store.StartInvestigation(id, plan.Checks, agents.Count, queue);
            return runs is null ? Results.Problem("Расследование уже идёт.", statusCode: 409)
                : Results.Accepted($"/runs/{id}/investigation", plan.Report(runs));
        });

        group.MapPost("/stop", async (Guid id, HttpRequest request, RunStore store, RunExecutor executor) =>
        {
            if (!request.HasJsonContentType()) return Results.StatusCode(415);
            var runs = store.InvestigationRuns(id);
            if (runs.Length == 0) return Results.NotFound();
            // Cancel queued checks before releasing the agents from the active one.
            foreach (var run in runs.Reverse().Where(r => r.Status is RunStatus.Created or RunStatus.Running))
                await executor.StopAsync(run.Id, CancellationToken.None);
            return Results.Accepted();
        });

        group.MapPost("/explanation", async (Guid id, HttpRequest request, RunStore store,
            RunExplanationClient client, CancellationToken token) =>
        {
            if (!request.HasJsonContentType()) return Results.StatusCode(415);
            if (store.Get(id, false) is not { } run || Investigation.Plan(run) is not { } plan)
                return Results.NotFound();
            var report = plan.Report(store.InvestigationRuns(id));
            if (report.Status != "completed")
                return Results.Problem("Нет полной серии замеров.", statusCode: 409);
            return await client.ExplainInvestigationAsync(report, token);
        });
    }
}
