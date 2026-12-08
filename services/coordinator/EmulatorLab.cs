using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

namespace Bendmark.Coordinator;

public sealed record EmulatorRunConfiguration(JsonElement Settings, double CapacityRps);

internal sealed class EmulatorLab(IHttpClientFactory clients, IConfiguration configuration) : IDisposable
{
    public const string ClientName = "EmulatorLab";
    private readonly Uri? _origin = TelemetryOptions.ParseHttpUrl(configuration["Emulator:Origin"]);
    private readonly SemaphoreSlim _gate = new(1);

    public async Task<Run> QueueRunAsync(Scenario scenario, int agentCount, RunStore store, RunQueue queue,
        CancellationToken cancellationToken)
    {
        // Запись о будущем прогоне и смена настроек упорядочены даже при двух вкладках.
        var managed = Manages(scenario.Target?.Url);
        if (managed)
            await _gate.WaitAsync(cancellationToken);
        try
        {
            EmulatorRunConfiguration? configuration = null;
            if (managed)
            {
                var (status, data) = await RequestAsync(HttpMethod.Get, null, cancellationToken);
                if (status == HttpStatusCode.OK)
                    configuration = ParseConfiguration(data);
            }

            var run = store.Create(scenario, agentCount, configuration);
            queue.Enqueue(run.Id);
            return run;
        }
        finally
        {
            if (managed)
                _gate.Release();
        }
    }

    public Task<IResult> ReadAsync(CancellationToken cancellationToken) =>
        SendAsync(HttpMethod.Get, null, cancellationToken);

    public async Task<IResult> UpdateAsync(HttpRequest request, RunStore store, CancellationToken cancellationToken)
    {
        if (!request.HasJsonContentType())
            return Results.StatusCode(StatusCodes.Status415UnsupportedMediaType);

        await _gate.WaitAsync(cancellationToken);
        try
        {
            if (store.HasPendingTarget(Manages))
                return Results.Problem("У эмулятора есть активный или ожидающий прогон. Дождись его завершения.",
                    statusCode: StatusCodes.Status409Conflict);

            return await SendAsync(HttpMethod.Put, request.Body, cancellationToken);
        }
        finally
        {
            _gate.Release();
        }
    }

    private bool Manages(string? targetUrl) =>
        _origin is not null && TelemetryOptions.ParseHttpUrl(targetUrl) is { } target &&
        Uri.Compare(target, _origin, UriComponents.SchemeAndServer, UriFormat.SafeUnescaped,
            StringComparison.OrdinalIgnoreCase) == 0;

    private async Task<IResult> SendAsync(HttpMethod method, Stream? body, CancellationToken cancellationToken)
    {
        var (status, data) = await RequestAsync(method, body, cancellationToken);
        if (status is null || data is null)
            return Unavailable();
        if (status != HttpStatusCode.OK)
            return Results.Json(data.Value, statusCode: (int)status.Value);
        if (ParseConfiguration(data) is not { } config)
            return Unavailable();

        return Results.Ok(new
        {
            target_url = new Uri(_origin!, "/work").AbsoluteUri,
            settings = config.Settings,
            capacity_rps = config.CapacityRps,
        });
    }

    private static EmulatorRunConfiguration? ParseConfiguration(JsonElement? data)
    {
        if (data is not { ValueKind: JsonValueKind.Object } root ||
            !root.TryGetProperty("settings", out var settings) || settings.ValueKind != JsonValueKind.Object ||
            !root.TryGetProperty("capacity_rps", out var capacity) || capacity.ValueKind != JsonValueKind.Number ||
            !capacity.TryGetDouble(out var rps) || !double.IsFinite(rps) || rps < 0)
            return null;

        return new EmulatorRunConfiguration(settings, rps);
    }

    private async Task<(HttpStatusCode? Status, JsonElement? Data)> RequestAsync(
        HttpMethod method, Stream? body, CancellationToken cancellationToken)
    {
        if (_origin is null)
            return (null, null);
        using var client = clients.CreateClient(ClientName);
        using var request = new HttpRequestMessage(method, new Uri(_origin, "/config"));
        if (body is not null)
        {
            request.Content = new StreamContent(body);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        }

        try
        {
            using var response = await client.SendAsync(request, cancellationToken);
            if (response.StatusCode is not (HttpStatusCode.OK or HttpStatusCode.BadRequest or HttpStatusCode.Conflict))
                return (null, null);
            using var payload = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancellationToken));
            return (response.StatusCode, payload.RootElement.Clone());
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return (null, null);
        }
        catch (Exception e) when (e is HttpRequestException or IOException or JsonException)
        {
            return (null, null);
        }
    }

    private static IResult Unavailable() =>
        Results.Problem("Эмулятор недоступен. В Compose его запускает профиль emulator.",
            statusCode: StatusCodes.Status503ServiceUnavailable);

    public void Dispose() => _gate.Dispose();
}
