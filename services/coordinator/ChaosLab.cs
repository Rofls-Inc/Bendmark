using System.Text.Json;
using System.Threading.Channels;

namespace Bendmark.Coordinator;

internal sealed record FaultSettings(int DelayMs = 0, int JitterMs = 0, int DropPercent = 0, int ResetAfterMs = 0)
{
    public bool Valid() => DelayMs is >= 0 and <= 3000 && JitterMs is >= 0 and <= 1000
        && DropPercent is >= 0 and <= 100 && ResetAfterMs is >= 0 and <= 10000;
}

internal sealed record ChaosPlan(int Rate, FaultSettings Faults);
internal sealed record ChaosTrial(Guid Id, ChaosPlan Plan, string Status, Guid[] Runs, string? Error = null);

// One experiment owns the proxy until cleanup completes, including when the UI disconnects.
internal sealed class ChaosLab(IHttpClientFactory clients, IConfiguration config, RunStore store,
    RunQueue queue, AgentGroup agents, RunExecutor executor, ILogger<ChaosLab> log) : BackgroundService
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };
    private static readonly string[] Phases = ["До сбоя", "Сбой", "После сбоя"];
    private readonly Channel<ChaosTrial> _jobs = Channel.CreateUnbounded<ChaosTrial>();
    private readonly SemaphoreSlim _gate = new(1);
    private volatile ChaosTrial? _latest;
    private CancellationTokenSource? _stop;

    private async Task<JsonElement> ControlAsync(FaultSettings? settings, CancellationToken token)
    {
        var url = config["Chaos:ControlUrl"] ?? throw new HttpRequestException("Chaos:ControlUrl missing");
        using var client = clients.CreateClient(nameof(ChaosLab));
        using var response = settings is null ? await client.GetAsync(url, token)
            : await client.PutAsJsonAsync(url, settings, Json, token);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>(token);
    }

    public async Task<IResult> Control(FaultSettings? settings, CancellationToken token)
    {
        if (settings is not null && !settings.Valid())
            return Results.Problem("Проверьте параметры сбоя.", statusCode: 400);
        await _gate.WaitAsync(token);
        try
        {
            if (settings is not null && _stop is not null)
                return Results.Conflict(new { detail = "Сначала остановите эксперимент." });
            var control = await ControlAsync(settings, token);
            return Results.Ok(new { control, trial = _latest });
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or JsonException)
        {
            return Results.Problem("Инжектор недоступен. Проверьте контейнер abstock-chaos.", statusCode: 503);
        }
        finally { _gate.Release(); }
    }

    public async Task<IResult> Start(ChaosPlan plan)
    {
        if (plan.Rate is < 1 or > 100 || plan.Faults is null || !plan.Faults.Valid() || plan.Faults == new FaultSettings())
            return Results.Problem("Укажите 1–100 запр/с и хотя бы один сбой.", statusCode: 400);
        await _gate.WaitAsync();
        try
        {
            if (_stop is not null || store.HasPendingTarget(_ => true))
                return Results.Conflict(new { detail = "Дождитесь окончания текущего прогона." });
            _stop = new CancellationTokenSource();
            var job = new ChaosTrial(Guid.NewGuid(), plan, "running", []);
            _latest = job;
            _jobs.Writer.TryWrite(job);
            return Results.Accepted("/chaos", job);
        }
        finally { _gate.Release(); }
    }

    public async Task<IResult> Cancel(Guid id)
    {
        await _gate.WaitAsync();
        try
        {
            if (_stop is null || _latest?.Id != id) return Results.Conflict(new { detail = "Эксперимент уже завершён." });
            _stop.Cancel();
            return Results.Accepted("/chaos");
        }
        finally { _gate.Release(); }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await foreach (var trial in _jobs.Reader.ReadAllAsync(stoppingToken))
            await MeasureAsync(trial, stoppingToken);
    }

    private async Task MeasureAsync(ChaosTrial trial, CancellationToken stoppingToken)
    {
        using var cancel = CancellationTokenSource.CreateLinkedTokenSource(_stop!.Token, stoppingToken);
        var status = "completed";
        string? error = null;
        Guid? active = null;
        var agentCount = agents.Count;
        try
        {
            var faults = trial.Plan.Faults;
            for (var i = 0; i < Phases.Length; i++)
            {
                // Shorter than the injector's 60 s fallback lease, including time in the queue.
                using var phase = CancellationTokenSource.CreateLinkedTokenSource(cancel.Token);
                phase.CancelAfter(TimeSpan.FromSeconds(45));
                var token = phase.Token;
                await ControlAsync(i == 1 ? faults : new(), token);
                token.ThrowIfCancellationRequested();
                var run = store.Create(new Scenario
                {
                    Name = $"Chaos {trial.Id.ToString("N")[..6]} · {Phases[i]}" + (i == 1
                        ? $" · {faults.DelayMs} + 0–{faults.JitterMs} мс · {faults.DropPercent}% · обрыв {faults.ResetAfterMs} мс" : ""),
                    Target = new Target { Method = "GET", Url = "http://abstock-chaos:8081/" },
                    Steps = [new Step { TargetRps = trial.Plan.Rate, DurationSeconds = 5 }],
                }, agentCount);
                active = run.Id;
                queue.Enqueue(run.Id);
                trial = trial with { Runs = [..trial.Runs, run.Id] };
                _latest = trial;
                do
                {
                    await Task.Delay(300, token);
                    run = store.Get(run.Id, includeTelemetry: false)!;
                } while (run.Status is RunStatus.Created or RunStatus.Running);
                active = null;
                if (run.Status != RunStatus.Completed)
                {
                    status = run.Status == RunStatus.Aborted ? "aborted" : "failed";
                    error = run.Error;
                    break;
                }
            }
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested)
        {
            status = "aborted";
        }
        catch (Exception e)
        {
            log.LogWarning(e, "Chaos experiment {Id} failed", trial.Id);
            status = "failed";
            error = "Не удалось выполнить этап. Проверьте доступность инжектора и агентов.";
        }
        finally
        {
            try
            {
                await ControlAsync(new(), CancellationToken.None);
            }
            catch (Exception e)
            {
                log.LogWarning(e, "Chaos reset failed");
                status = "failed";
                error = "Сброс не подтверждён. Инжектор автоматически снимает сбой через 60 с.";
            }
            if (active is Guid id)
            {
                try { await executor.StopAsync(id, CancellationToken.None); }
                catch (Exception e) { log.LogWarning(e, "Could not stop run {Run}", id); }
            }
            await _gate.WaitAsync(CancellationToken.None);
            _latest = trial with { Status = status, Error = error };
            _stop.Dispose();
            _stop = null;
            _gate.Release();
        }
    }
}
