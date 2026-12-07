using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Extensions.Options;

namespace Bendmark.Coordinator;

public sealed class TelemetryOptions
{
    public const string SectionName = "Telemetry";

    public string? Url { get; set; }
    public string? TargetOrigin { get; set; }
    public string? PrometheusUrl { get; set; }
    public string? PrometheusTargetOrigin { get; set; }
    public double IntervalSeconds { get; set; } = 1;
    public double TimeoutSeconds { get; set; } = 0.5;

    internal static Uri? ParseHttpUrl(string? value) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri) &&
        uri.Scheme is "http" or "https" && !string.IsNullOrEmpty(uri.Host)
            ? uri
            : null;

    internal static bool IsHttpOrigin(string? value) =>
        ParseHttpUrl(value) is { AbsolutePath: "/", Query: "", Fragment: "", UserInfo: "" };
}

public sealed record ProcessMetrics(double? CpuPercent, double? MemoryBytes, double? ActiveHttpRequests);

public sealed record TelemetrySnapshot(
    int SchemaVersion,
    DateTime CapturedAt,
    DateTime StartedAt,
    long? WorkersBusy,
    long? WorkersTotal,
    long? QueueLength,
    long? QueueCapacity,
    long? CompletedTotal,
    long? RejectedTotal)
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public ProcessMetrics? Process { get; init; }

    internal bool IsValid() =>
        SchemaVersion == 1 &&
        CapturedAt.Kind == DateTimeKind.Utc &&
        StartedAt.Kind == DateTimeKind.Utc &&
        StartedAt <= CapturedAt &&
        WorkersBusy is null or >= 0 &&
        WorkersTotal is null or >= 0 &&
        QueueLength is null or >= 0 &&
        QueueCapacity is null or >= 0 &&
        CompletedTotal is null or >= 0 &&
        RejectedTotal is null or >= 0 &&
        !(WorkersBusy > WorkersTotal) &&
        !(QueueLength > QueueCapacity);
}

public sealed record TelemetrySample(Guid RunId, DateTime ObservedAt, TelemetrySnapshot Snapshot);

public enum TelemetryStatus
{
    Disabled,
    Unavailable,
    Partial,
    Complete,
}

public sealed record RunTelemetry(
    TelemetryStatus Status,
    int FailedPolls,
    IReadOnlyList<TelemetrySample> Snapshots)
{
    public static RunTelemetry Disabled { get; } = new(TelemetryStatus.Disabled, 0, []);
}

public sealed class TelemetryCollector(
    IHttpClientFactory clients,
    IOptions<TelemetryOptions> options,
    RunStore store,
    TimeProvider time,
    ILogger<TelemetryCollector> logger)
{
    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
    };

    private readonly TelemetryOptions _options = options.Value;

    public bool Enabled => !string.IsNullOrWhiteSpace(_options.Url) ||
        !string.IsNullOrWhiteSpace(_options.PrometheusUrl);

    internal TelemetrySource? SourceFor(string? targetUrl)
    {
        var target = TelemetryOptions.ParseHttpUrl(targetUrl);
        if (target is null)
            return null;

        var source = TelemetryOptions.ParseHttpUrl(_options.Url);
        var origin = TelemetryOptions.ParseHttpUrl(_options.TargetOrigin) ?? source;
        if (source is not null && MatchesOrigin(target, origin))
            return new TelemetrySource(source, IsPrometheus: false);

        var prometheus = TelemetryOptions.ParseHttpUrl(_options.PrometheusUrl);
        return prometheus is not null && MatchesOrigin(target, TelemetryOptions.ParseHttpUrl(_options.PrometheusTargetOrigin))
            ? new TelemetrySource(PrometheusTelemetry.QueryUrl(prometheus), IsPrometheus: true)
            : null;
    }

    private static bool MatchesOrigin(Uri target, Uri? origin) =>
        origin is not null && Uri.Compare(target, origin, UriComponents.SchemeAndServer, UriFormat.SafeUnescaped,
            StringComparison.OrdinalIgnoreCase) == 0;

    internal async Task CollectAsync(Guid runId, TelemetrySource? source, CancellationToken cancellationToken)
    {
        if (source is null)
            return;

        using var client = clients.CreateClient(TelemetryOptions.SectionName);
        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                var snapshot = await PollAsync(client, runId, source, cancellationToken);
                store.AddTelemetryPoll(runId, time.GetUtcNow().UtcDateTime, snapshot);
                await Task.Delay(TimeSpan.FromSeconds(_options.IntervalSeconds), time, cancellationToken);
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            // Отменённый при завершении прогона запрос не считается пропуском.
        }
    }

    private async Task<TelemetrySnapshot?> PollAsync(
        HttpClient client, Guid runId, TelemetrySource source, CancellationToken cancellationToken)
    {
        try
        {
            // GetAsync буферизует тело в пределах лимита клиента. Тайм-аут охватывает и тело.
            using var response = await client.GetAsync(source.Url, cancellationToken);
            if (response.StatusCode != HttpStatusCode.OK)
            {
                logger.LogDebug("Источник телеметрии прогона {RunId} ответил {Status}", runId, response.StatusCode);
                return null;
            }

            var body = await response.Content.ReadAsStreamAsync(cancellationToken);
            if (source.IsPrometheus)
                return await PrometheusTelemetry.ReadAsync(body, cancellationToken);

            var snapshot = await JsonSerializer.DeserializeAsync<TelemetrySnapshot>(body, Json, cancellationToken);
            return snapshot is not null && snapshot.IsValid() ? snapshot : null;
        }
        catch (Exception e) when (e is HttpRequestException or IOException or JsonException ||
                                  e is OperationCanceledException && !cancellationToken.IsCancellationRequested)
        {
            cancellationToken.ThrowIfCancellationRequested();
            logger.LogDebug(e, "Не удалось опросить источник телеметрии прогона {RunId}", runId);
            return null;
        }
    }
}

internal sealed record TelemetrySource(Uri Url, bool IsPrometheus);
