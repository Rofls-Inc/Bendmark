using Grpc.Core;

namespace Bendmark.Coordinator;

public sealed record PoolSelection(int Count);
public sealed record CalibrationRequest(int Rate);
public sealed record CalibrationResult(int AgentCount, Guid RunId, string Status, double? SuccessfulRps,
    double? P99Ms, ulong Skipped, ulong Errors, bool Passed);
public sealed record CalibrationState(string Status, int Rate, int[] Candidates,
    IReadOnlyList<CalibrationResult> Results, int? Testing = null, Guid? RunId = null,
    int? Recommended = null, string? Message = null);

// Calibration is bounded and uses only the coordinator's built-in local target.
// It goes through the normal serial RunQueue, so runs cannot share agents.
public sealed class AgentPool(AgentGroup group, RunStore store, RunQueue queue, RunExecutor executor,
    IConfiguration config, IHostApplicationLifetime lifetime, ILogger<AgentPool> log)
{
    private readonly Lock _gate = new();
    private CalibrationState? _calibration;
    private CancellationTokenSource? _cancel;
    private bool Enabled => config.GetValue<bool>("AgentPool:CalibrationEnabled");
    private const string TargetUrl = "http://coordinator:5080/agents/calibration-target";
    private const double Seconds = 4;
    internal static int[] Candidates(int available) => new[] { 1, 2, 3, 4, 6, 8, 10, 16, 24, 32 }
        .Where(n => n <= available).Append(available).Distinct().Order().ToArray();

    public async Task<IResult> ReadAsync(CancellationToken token)
    {
        var selected = group.Count;
        CalibrationState? calibration;
        lock (_gate) calibration = _calibration;
        var states = await Task.WhenAll(group.Agents.Select(async agent =>
        {
            AgentLiveStatus? live = null;
            string connection;
            try
            {
                live = await agent.Runner.StatusAsync(token);
                connection = live is null ? "unsupported" : "online";
            }
            catch (RpcException e) when (e.StatusCode == StatusCode.Unimplemented) { connection = "unsupported"; }
            catch (Exception e) when (e is RpcException or HttpRequestException or OperationCanceledException)
            { connection = "offline"; }
            return new { agent.Number, agent.Address, Selected = agent.Number <= selected, Connection = connection, Live = live };
        }));
        return Results.Ok(new { Selected = selected, Available = group.AvailableCount, CalibrationEnabled = Enabled,
            SampledAt = DateTimeOffset.UtcNow, Agents = states, Calibration = calibration });
    }

    public IResult Select(PoolSelection selection)
    {
        lock (_gate)
        {
            if (_cancel is not null) return Results.Conflict(new { detail = "Сначала завершите подбор конфигурации." });
            if (selection.Count < 1 || selection.Count > group.AvailableCount) return Results.Problem($"Укажите от 1 до {group.AvailableCount} агентов.", statusCode: 400);
            store.SaveAgentSelection(selection.Count);
            group.Select(selection.Count);
            return Results.Ok(new { selected = group.Count });
        }
    }

    public IResult Start(CalibrationRequest request)
    {
        if (!Enabled) return Results.Problem("Локальная калибровка не включена в этом стенде.", statusCode: 409);
        if (request.Rate is < 120 or > 12000) return Results.Problem("Локальная калибровка: от 120 до 12 000 запр/с.", statusCode: 400);
        lock (_gate)
        {
            if (_cancel is not null || store.HasPendingTarget(_ => true))
                return Results.Conflict(new { detail = "Дождитесь окончания текущих прогонов." });
            _cancel = CancellationTokenSource.CreateLinkedTokenSource(lifetime.ApplicationStopping);
            var state = new CalibrationState("running", request.Rate, Candidates(group.AvailableCount), []);
            _calibration = state;
            var token = _cancel.Token;
            _ = Task.Run(() => MeasureAsync(state, token));
            return Results.Accepted("/agents", state);
        }
    }

    public IResult Cancel()
    {
        lock (_gate)
        {
            if (_cancel is null) return Results.Conflict(new { detail = "Подбор уже завершён." });
            _cancel.Cancel();
            return Results.Accepted("/agents");
        }
    }

    internal static CalibrationResult Evaluate(Run run, int rate)
    {
        var last = run.Steps.LastOrDefault();
        bool passed = run.Status == RunStatus.Completed && run.Steps.Count == 2 &&
            run.Steps.All(s => !AnalysisPlan.ExcessiveSkips(s) && s.Errors.Count == 0 &&
                s.SuccessfulRpsInStep >= s.TargetRps * .98 && s.LatencyMs.P99 <= 100) &&
            last?.TargetRps == rate;
        return new(run.AgentCount, run.Id, run.Status.ToString().ToLowerInvariant(), last?.SuccessfulRpsInStep,
            last?.LatencyMs.P99, (ulong)run.Steps.Sum(s => (decimal)s.SkippedCount),
            (ulong)run.Steps.Sum(s => (decimal)s.Errors.Count), passed);
    }

    private async Task MeasureAsync(CalibrationState state, CancellationToken token)
    {
        Guid? active = null;
        try
        {
            foreach (var count in state.Candidates)
            {
                token.ThrowIfCancellationRequested();
                // No user-supplied URL, method, or duration can reach this path.
                var run = store.Create(new Scenario { Name = $"Калибровка · {count} аг. · {state.Rate} запр/с",
                    Target = new Target { Method = "GET", Url = TargetUrl },
                    Steps = [new Step { TargetRps = state.Rate / 2.0, DurationSeconds = Seconds },
                        new Step { TargetRps = state.Rate, DurationSeconds = Seconds }] }, count);
                active = run.Id;
                state = state with { Testing = count, RunId = run.Id };
                Publish(state);
                queue.Enqueue(run.Id);
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
                deadline.CancelAfter(TimeSpan.FromSeconds(60));
                while (run.Status is RunStatus.Created or RunStatus.Running)
                {
                    await Task.Delay(250, deadline.Token);
                    run = store.Get(run.Id, includeTelemetry: false)!;
                }
                active = null;
                state = state with { Results = [..state.Results, Evaluate(run, state.Rate)], Testing = null, RunId = null };
                Publish(state);
            }
            var best = state.Results.FirstOrDefault(r => r.Passed);
            lock (_gate)
            {
                token.ThrowIfCancellationRequested();
                _calibration = state with { Status = "completed", Recommended = best?.AgentCount,
                    Message = best is null ? "Ни одна конфигурация не прошла критерии. Текущий выбор сохранён." : "Найдена минимальная конфигурация, прошедшая обе локальные ступени. Примените её вручную при необходимости." };
            }
        }
        catch (Exception e)
        {
            if (active is { } id)
                try { await executor.StopAsync(id, CancellationToken.None); } catch (Exception stopError) { log.LogWarning(stopError, "Calibration stop failed"); }
            if (e is not OperationCanceledException) log.LogWarning(e, "Calibration failed");
            Publish(state with { Status = token.IsCancellationRequested ? "cancelled" : "failed", Testing = null, RunId = null,
                Message = token.IsCancellationRequested ? "Подбор остановлен." : "Подбор не завершился. Проверьте стенд." });
        }
        finally
        {
            lock (_gate) { _cancel?.Dispose(); _cancel = null; }
        }
    }

    private void Publish(CalibrationState state) { lock (_gate) _calibration = state; }
}
