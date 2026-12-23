using System.Globalization;
using System.Text.Json;

namespace Bendmark.Coordinator;

internal static class PrometheusTelemetry
{
    private const string Uptime = """process_uptime_seconds{job="abstock"}""";
    // После перезапуска несколько серий могут кратко сосуществовать. Берём самый свежий экземпляр.
    private const string Latest = "topk(1, timestamp(" + Uptime + "))";
    private static readonly string Query = string.Join(" or ",
        Series(Latest, "captured"),
        Series($"timestamp({Uptime}) - {Uptime}", "started"),
        Series("""100 * sum by (job, instance) (rate(process_cpu_time_seconds_total{job="abstock"}[5s]))""", "cpu"),
        Series("""process_memory_usage_bytes{job="abstock"}""", "memory"),
        Series("""sum by (job, instance) (http_server_active_requests{job="abstock"})""", "active_http"));

    private static string Series(string expression, string metric) =>
        $"""label_replace(({expression}) and on(job, instance) {Latest}, "bendmark_metric", "{metric}", "job", ".*")""";

    internal static Uri QueryUrl(Uri origin) => new(origin,
        "/api/v1/query?lookback_delta=3s&query=" + Uri.EscapeDataString(Query));

    internal static async Task<TelemetrySnapshot?> ReadAsync(Stream body, CancellationToken cancellationToken)
    {
        using var document = await JsonDocument.ParseAsync(body, cancellationToken: cancellationToken);
        if (document.RootElement is not { ValueKind: JsonValueKind.Object } root ||
            !root.TryGetProperty("status", out var status) || status.ValueKind != JsonValueKind.String ||
            status.GetString() != "success" ||
            !root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object ||
            !data.TryGetProperty("result", out var result) || result.ValueKind != JsonValueKind.Array)
            return null;

        var values = new Dictionary<string, double>();
        foreach (var sample in result.EnumerateArray())
        {
            if (sample.ValueKind == JsonValueKind.Object &&
                sample.TryGetProperty("metric", out var labels) && labels.ValueKind == JsonValueKind.Object &&
                labels.TryGetProperty("bendmark_metric", out var name) && name.ValueKind == JsonValueKind.String &&
                sample.TryGetProperty("value", out var value) && value.ValueKind == JsonValueKind.Array &&
                value.GetArrayLength() == 2 && value[1].ValueKind == JsonValueKind.String &&
                double.TryParse(value[1].GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var metric) &&
                double.IsFinite(metric) && metric >= 0)
                values[name.GetString()!] = metric;
        }

        if (!values.TryGetValue("captured", out var captured) || !values.TryGetValue("started", out var started) ||
            started <= 0 || captured < started || captured >= (DateTime.MaxValue - DateTime.UnixEpoch).TotalSeconds)
            return null;

        double? Read(string key) => values.TryGetValue(key, out var value) ? value : null;
        var process = new ProcessMetrics(Read("cpu"), Read("memory"), Read("active_http"));
        if (process is { CpuPercent: null, MemoryBytes: null, ActiveHttpRequests: null })
            return null;

        return new TelemetrySnapshot(1, DateTime.UnixEpoch.AddSeconds(captured), DateTime.UnixEpoch.AddSeconds(started),
            null, null, null, null, null, null) { Process = process };
    }
}
