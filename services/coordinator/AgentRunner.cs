using System.Runtime.CompilerServices;
using Grpc.Core;
using Microsoft.Extensions.Options;
using Proto = Bendmark.Contracts.V1;

namespace Bendmark.Coordinator;

// Точка подмены агента: в приложении — GrpcAgentRunner, в тестах — фейк
public interface IAgentRunner
{
    // Один вызов на весь сценарий. Возвращает полные ступени по мере готовности.
    // Ошибки агента приходят как RpcException с кодом из контракта (proto/README.md)
    IAsyncEnumerable<StepResultDto> RunAsync(Guid runId, Scenario scenario, CancellationToken cancellationToken);

    // true, если агент нашёл и остановил идущий прогон с этим id
    Task<bool> StopAsync(Guid runId, CancellationToken cancellationToken);
    Task<AgentLiveStatus?> StatusAsync(CancellationToken token) => Task.FromResult<AgentLiveStatus?>(null);
}

public sealed record AgentLiveStatus(bool Running, string RunId, uint StepIndex, uint ActiveSlots, uint SlotLimit,
    ulong Completed, ulong Skipped, ulong Errors, double? CpuSeconds, ulong? RssBytes);

public sealed class AgentOptions
{
    public const string SectionName = "Agent";

    // Адрес gRPC-сервера агента (h2c), если агент один
    public string Address { get; set; } = "http://agent:50051";

    // Адреса нескольких агентов (#78). Если список не пуст, Address не используется
    public List<string> Addresses { get; set; } = [];

    // Адреса, на которых идёт прогон: Addresses или один Address
    public IReadOnlyList<string> ResolveAddresses() => Addresses.Count > 0 ? Addresses : [Address];

    // Один агент, указанный дважды, получил бы два Run одного прогона и ответил бы «занят».
    // Адреса сравниваются как URL: http://agent:50051 и http://AGENT:50051/ - один агент
    public bool HasDuplicateAddresses()
    {
        var uris = Addresses
            .Select(address => Uri.TryCreate(address, UriKind.Absolute, out var uri) ? uri : null)
            .OfType<Uri>()
            .ToList();
        return uris.Distinct().Count() != uris.Count;
    }

    // Таймаут одного HTTP-запроса агента. Нужен, чтобы оценить срок вызова Run:
    // последние запросы ступени могут ждать ответа до этого таймаута
    public double RequestTimeoutSeconds { get; set; } = 5;

    // Сколько раз повторить Run, если агент ответил RESOURCE_EXHAUSTED (занят другим прогоном).
    // 0 - без повторов. Всего вызовов Run - до BusyRetryCount + 1
    public int BusyRetryCount { get; set; } = 3;

    // Пауза перед каждым повтором
    public double BusyRetryDelaySeconds { get; set; } = 5;

    public TimeSpan BusyRetryDelay => TimeSpan.FromSeconds(BusyRetryDelaySeconds);

    public static readonly TimeSpan RunDeadlineMargin = TimeSpan.FromSeconds(30);

    // Сумма длительностей + ступени × таймаут запроса + 30 с запаса
    public TimeSpan RunCallTimeout(Scenario scenario)
    {
        var steps = scenario.Steps ?? [];
        var seconds = steps.Sum(step => step.DurationSeconds) + steps.Count * RequestTimeoutSeconds;
        return TimeSpan.FromSeconds(seconds) + RunDeadlineMargin;
    }

    // Stop отвечает после прекращения нагрузки: агент ждёт незавершённые запросы
    // не дольше их таймаута, плюс 5 с запаса на сеть
    public TimeSpan StopCallTimeout => TimeSpan.FromSeconds(RequestTimeoutSeconds + 5);
}

public sealed class GrpcAgentRunner : IAgentRunner
{
    private readonly Proto.AgentService.AgentServiceClient _client;
    private readonly AgentOptions _options;

    public GrpcAgentRunner(ChannelBase channel, IOptions<AgentOptions> options)
    {
        _client = new Proto.AgentService.AgentServiceClient(channel);
        _options = options.Value;
    }

    public async IAsyncEnumerable<StepResultDto> RunAsync(
        Guid runId,
        Scenario scenario,
        [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        var request = new Proto.RunRequest { RunId = runId.ToString(), Scenario = ToProto(scenario) };
        var deadline = DateTime.UtcNow + _options.RunCallTimeout(scenario);

        // Dispose вызова отменяет его, если перечисление прервали раньше конца потока
        using var call = _client.Run(request, deadline: deadline, cancellationToken: cancellationToken);
        await foreach (var response in call.ResponseStream.ReadAllAsync(cancellationToken))
            yield return ToDto(response.StepResult);
    }

    public async Task<bool> StopAsync(Guid runId, CancellationToken cancellationToken)
    {
        var response = await _client.StopAsync(
            new Proto.StopRequest { RunId = runId.ToString() },
            deadline: DateTime.UtcNow + _options.StopCallTimeout,
            cancellationToken: cancellationToken);
        return response.WasRunning;
    }

    public async Task<AgentLiveStatus?> StatusAsync(CancellationToken token)
    {
        var r = await _client.GetStatusAsync(new Proto.GetStatusRequest(),
            deadline: DateTime.UtcNow.AddSeconds(2), cancellationToken: token);
        return new(r.Running, r.RunId, r.StepIndex, r.ActiveSlots, r.SlotLimit,
            r.Completed, r.Skipped, r.Errors, r.HasCpuSeconds ? r.CpuSeconds : null, r.HasRssBytes ? r.RssBytes : null);
    }

    private static Proto.Scenario ToProto(Scenario scenario)
    {
        var target = new Proto.Target
        {
            Url = scenario.Target?.Url ?? "",
            Method = scenario.Target?.Method ?? "",
            Body = scenario.Target?.Body ?? "",
        };
        foreach (var (name, value) in scenario.Target?.Headers ?? [])
            target.Headers[name] = value ?? "";

        var result = new Proto.Scenario { Name = scenario.Name ?? "", Target = target };
        foreach (var step in scenario.Steps ?? [])
            result.Steps.Add(new Proto.Step { TargetRps = step.TargetRps, DurationSeconds = step.DurationSeconds });
        return result;
    }

    private static StepResultDto ToDto(Proto.StepResult? step)
    {
        if (step is null)
            throw new AgentProtocolException("Агент прислал ответ без step_result");

        var latency = step.LatencyMs;
        var values = new[]
        {
            step.TargetRps, step.DurationSeconds, step.ThroughputRps,
            latency?.P50 ?? 0, latency?.P90 ?? 0, latency?.P99 ?? 0,
        };
        // NaN и бесконечность не сериализуются в JSON и ломали бы GET /runs/{id}
        if (!values.All(double.IsFinite))
            throw new AgentProtocolException($"Агент прислал нечисловые метрики в ступени {step.Index}");

        var errors = step.Errors?.Count ?? 0;
        ulong? successfulInStep = step.HasSuccessfulCompletedInStep ? step.SuccessfulCompletedInStep : null;
        if (successfulInStep is { } count && (count > step.RequestCount || errors > step.RequestCount - count))
            throw new AgentProtocolException($"Счётчик успешных ответов в окне превышает число успешных запросов в ступени {step.Index}");

        var hasLoadWindow = step.HasLoadStartedUnixUs && step.HasLoadEndedUnixUs &&
            step.LoadStartedUnixUs > 0 && step.LoadStartedUnixUs < step.LoadEndedUnixUs;

        return StepResultDto.Create(
            step.Index,
            step.TargetRps,
            step.DurationSeconds,
            step.RequestCount,
            step.ThroughputRps,
            new LatencyDto { P50 = latency?.P50 ?? 0, P90 = latency?.P90 ?? 0, P99 = latency?.P99 ?? 0 },
            errors,
            step.SkippedCount,
            successfulInStep) with
        {
            LoadStartedUnixUs = hasLoadWindow ? step.LoadStartedUnixUs : null,
            LoadEndedUnixUs = hasLoadWindow ? step.LoadEndedUnixUs : null,
            RequestSamples = step.RequestSamples.Count == 0 ? null : step.RequestSamples
                .Where(s => s.ScheduledUs >= 0 && s.StartedUs >= s.ScheduledUs && s.FinishedUs >= s.StartedUs)
                .Take(128)
                .Select(s => new RequestSampleDto(1, s.ScheduledUs, s.StartedUs, s.FinishedUs, s.HttpCode, s.TimedOut))
                .ToArray(),
        };
    }
}

// Агент нарушил контракт (например, прислал ступени не по порядку)
public sealed class AgentProtocolException(string message) : Exception(message);
