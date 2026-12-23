using System.Text.Json;
using System.Text.Json.Serialization;
using Bendmark.Coordinator;
using Grpc.Net.Client;
using Microsoft.Extensions.Options;

var builder = WebApplication.CreateBuilder(args);

builder.Services.ConfigureHttpJsonOptions(options =>
{
    options.SerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower;
    options.SerializerOptions.NumberHandling = JsonNumberHandling.Strict;
    options.SerializerOptions.Converters.Add(new JsonStringEnumConverter(JsonNamingPolicy.SnakeCaseLower));
});

builder.Services.AddOptions<AgentOptions>()
    .Bind(builder.Configuration.GetSection(AgentOptions.SectionName))
    .Validate(o => o.Addresses.Count > 0 || Uri.TryCreate(o.Address, UriKind.Absolute, out _),
        "Agent:Address должен быть абсолютным URL, например http://agent:50051")
    .Validate(o => o.Addresses.All(address => Uri.TryCreate(address, UriKind.Absolute, out _)),
        "Agent:Addresses - список абсолютных URL, например http://agent-2:50051")
    .Validate(o => !o.HasDuplicateAddresses(), "Agent:Addresses: адреса агентов не должны повторяться")
    .Validate(o => double.IsFinite(o.RequestTimeoutSeconds) && o.RequestTimeoutSeconds > 0,
        "Agent:RequestTimeoutSeconds должен быть конечным числом больше нуля")
    .Validate(o => o.BusyRetryCount >= 0,
        "Agent:BusyRetryCount должен быть целым числом не меньше нуля")
    .Validate(o => double.IsFinite(o.BusyRetryDelaySeconds) && o.BusyRetryDelaySeconds is >= 0 and <= 3600,
        "Agent:BusyRetryDelaySeconds должен быть числом от 0 до 3600")
    .ValidateOnStart();

// Часы для пауз между повторами Run; тесты подменяют их, чтобы видеть начало паузы
builder.Services.AddSingleton(TimeProvider.System);

builder.Services.AddOptions<AnalyzerOptions>()
    .Bind(builder.Configuration.GetSection(AnalyzerOptions.SectionName))
    .Validate(o => Uri.TryCreate(o.Address, UriKind.Absolute, out _),
        "Analyzer:Address должен быть абсолютным URL, например http://analyzer:50052")
    .Validate(o => double.IsFinite(o.TimeoutSeconds) && o.TimeoutSeconds > 0,
        "Analyzer:TimeoutSeconds должен быть конечным числом больше нуля")
    .ValidateOnStart();

builder.Services.AddOptions<StorageOptions>()
    .Bind(builder.Configuration.GetSection(StorageOptions.SectionName))
    .Validate(o => !string.IsNullOrWhiteSpace(o.Path), "Storage:Path - путь к файлу SQLite")
    .ValidateOnStart();

builder.Services.AddOptions<TelemetryOptions>()
    .Bind(builder.Configuration.GetSection(TelemetryOptions.SectionName))
    .Validate(o => string.IsNullOrWhiteSpace(o.Url) ||
        TelemetryOptions.ParseHttpUrl(o.Url) is not null,
        "Telemetry:Url должен быть абсолютным HTTP(S) URL источника снимков")
    .Validate(o => string.IsNullOrWhiteSpace(o.TargetOrigin) ||
        TelemetryOptions.IsHttpOrigin(o.TargetOrigin),
        "Telemetry:TargetOrigin задаёт схему, хост и порт цели, например http://emulator:8080")
    .Validate(o => string.IsNullOrWhiteSpace(o.PrometheusUrl) ||
        TelemetryOptions.IsHttpOrigin(o.PrometheusUrl) && TelemetryOptions.IsHttpOrigin(o.PrometheusTargetOrigin),
        "Prometheus: задайте HTTP(S)-адрес сервера и origin цели в Telemetry:PrometheusUrl и Telemetry:PrometheusTargetOrigin")
    .Validate(o => o.IntervalSeconds is >= 0.01 and <= 3600,
        "Telemetry:IntervalSeconds должен быть числом от 0.01 до 3600")
    .Validate(o => o.TimeoutSeconds is >= 0.01 and <= 60,
        "Telemetry:TimeoutSeconds должен быть числом от 0.01 до 60")
    .ValidateOnStart();

builder.Services.AddHttpClient(TelemetryOptions.SectionName, (services, client) =>
{
    var options = services.GetRequiredService<IOptions<TelemetryOptions>>().Value;
    client.Timeout = TimeSpan.FromSeconds(options.TimeoutSeconds);
    client.MaxResponseContentBufferSize = 64 * 1024;
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler
{
    AllowAutoRedirect = false,
    UseCookies = false,
}).RemoveAllLoggers();
builder.Services.AddSingleton<TelemetryCollector>();
builder.Services.AddSingleton<RunMlClassifier>();
builder.Services.AddHttpClient(EmulatorLab.ClientName, client =>
{
    client.Timeout = TimeSpan.FromSeconds(3);
    client.MaxResponseContentBufferSize = 8 * 1024;
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler
{
    AllowAutoRedirect = false,
    UseCookies = false,
});
builder.Services.AddSingleton<EmulatorLab>();
builder.Services.AddHttpClient(nameof(ChaosLab), client =>
{
    client.Timeout = TimeSpan.FromSeconds(3);
    client.MaxResponseContentBufferSize = 4096;
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false });
builder.Services.AddSingleton<ChaosLab>();
builder.Services.AddHostedService(services => services.GetRequiredService<ChaosLab>());

builder.Services.AddHttpClient<RunExplanationClient>(client =>
{
    client.Timeout = TimeSpan.FromSeconds(25);
    client.MaxResponseContentBufferSize = 64 * 1024;
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler
{
    AllowAutoRedirect = false,
    UseCookies = false,
}).RemoveAllLoggers();

builder.Services.AddHttpClient<RunEmbeddingSearch>(client =>
{
    client.Timeout = TimeSpan.FromSeconds(8);
    client.MaxResponseContentBufferSize = 512 * 1024;
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler
{
    AllowAutoRedirect = false,
    UseCookies = false,
}).RemoveAllLoggers();

builder.Services.AddSingleton<RunStore>();
builder.Services.AddHealthChecks();
builder.Services.AddSingleton<RunQueue>();
builder.Services.AddSingleton<RunExecutor>();
builder.Services.AddSingleton<AgentPool>();
builder.Services.AddHostedService<RunWorker>();

// Агенты из Agent:Addresses или один Agent:Address (#78)
builder.Services.AddSingleton(services =>
{
    var group = AgentGroup.Connect(services.GetRequiredService<IOptions<AgentOptions>>());
    if (services.GetRequiredService<RunStore>().ReadAgentSelection() is { } saved)
        group.Select(Math.Clamp(saved, 1, group.AvailableCount));
    return group;
});

builder.Services.AddKeyedSingleton<GrpcChannel>(AnalyzerOptions.SectionName, (services, _) =>
    GrpcChannel.ForAddress(services.GetRequiredService<IOptions<AnalyzerOptions>>().Value.Address));
builder.Services.AddSingleton<IAnalyzer>(services => new GrpcAnalyzer(
    services.GetRequiredKeyedService<GrpcChannel>(AnalyzerOptions.SectionName),
    services.GetRequiredService<IOptions<AnalyzerOptions>>()));

var app = builder.Build();

// Проверка живости для healthcheck в docker-compose.yml
app.MapHealthChecks("/health");
app.MapGet("/agents", (AgentPool pool, CancellationToken token) => pool.ReadAsync(token));
app.MapPut("/agents/selection", (PoolSelection selection, AgentPool pool) => pool.Select(selection));
app.MapPost("/agents/calibration", (CalibrationRequest request, AgentPool pool) => pool.Start(request));
app.MapPost("/agents/calibration/stop", (AgentPool pool) => pool.Cancel());
app.MapGet("/agents/calibration-target", () => Results.NoContent());

app.MapGet("/chaos", (ChaosLab lab, CancellationToken token) => lab.Control(null, token));
app.MapPut("/chaos", (FaultSettings settings, ChaosLab lab, CancellationToken token) => lab.Control(settings, token));
app.MapPost("/chaos/trials", (ChaosPlan plan, ChaosLab lab) => lab.Start(plan));
app.MapPost("/chaos/trials/{id:guid}/stop", (Guid id, ChaosLab lab) => lab.Cancel(id));

app.MapGet("/emulator/config", (EmulatorLab lab, CancellationToken token) => lab.ReadAsync(token));
app.MapPut("/emulator/config", (HttpRequest request, EmulatorLab lab, RunStore store, CancellationToken token) =>
    lab.UpdateAsync(request, store, token));

app.MapPost("/runs", async (HttpRequest request, RunStore store, RunQueue queue, AgentGroup agents, int? agentCount,
    EmulatorLab lab, CancellationToken token) =>
{
    var (scenario, error) = await ScenarioReader.ReadAsync(request);
    if (error is not null)
        return error;

    var errors = ScenarioValidator.Validate(scenario);
    if (errors.Count > 0)
        return Results.ValidationProblem(errors);

    if (agentCount is { } count && (count < 1 || count > agents.AvailableCount))
        return Results.Problem($"Укажите от 1 до {agents.AvailableCount} агентов.", statusCode: 400);
    var run = await lab.QueueRunAsync(scenario!, agentCount ?? agents.Count, store, queue, token);
    return Results.Created($"/runs/{run.Id}", new { run.Id, run.Status });
});

// Список прогонов от новых к старым; следующая страница - ?before=<next_before>
const int DefaultPageSize = 20;
const int MaxPageSize = 100;
app.MapGet("/runs", (int? limit, Guid? before, bool? excludeCalibration, RunStore store) =>
{
    var pageSize = limit ?? DefaultPageSize;
    if (pageSize is < 1 or > MaxPageSize)
        return Results.ValidationProblem(new Dictionary<string, string[]>
        {
            ["limit"] = [$"Должно быть от 1 до {MaxPageSize}"],
        });

    return store.List(pageSize, before, excludeCalibration ?? false) is { } page
        ? Results.Ok(page)
        : Results.ValidationProblem(new Dictionary<string, string[]>
        {
            ["before"] = ["Прогона с таким id нет"],
        });
});

app.MapGet("/runs/{id:guid}", (Guid id, RunStore store, RunMlClassifier classifier) =>
    store.Get(id) is { } run ? Results.Ok(run with
    {
        MlDiagnosis = classifier.Predict(run),
        CanInvestigate = Investigation.Plan(run) is not null,
    }) : Results.NotFound());

// result.json для запуска анализатора из командной строки
app.MapGet("/runs/{id:guid}/result", (Guid id, RunStore store) => store.Get(id, includeTelemetry: false) switch
{
    null => Results.NotFound(),
    { } run when RunResultDto.CanExport(run) => Results.Ok(RunResultDto.From(run)),
    { } run => Results.Problem(
        statusCode: StatusCodes.Status409Conflict,
        detail: $"Результат есть только у прогона в статусе completed или aborted, сейчас {StatusName(run.Status)}"),
});

app.MapPost("/runs/{id:guid}/explanation", async (
    Guid id, HttpRequest request, RunStore store, RunExplanationClient explainer, CancellationToken cancellationToken) =>
{
    // JSON требует CORS preflight для запроса с чужого сайта.
    if (!request.HasJsonContentType())
        return Results.StatusCode(StatusCodes.Status415UnsupportedMediaType);

    var run = store.Get(id, includeTelemetry: false);
    if (run is null)
        return Results.NotFound();
    if (!RunExplanationClient.CanExplain(run))
        return Results.Problem("Нужны замеры завершённого или остановленного прогона и вывод анализатора.",
            statusCode: StatusCodes.Status409Conflict);

    return await explainer.ExplainAsync(run, cancellationToken);
});

app.MapPost("/runs/{id:guid}/experiment", async (Guid id, ExperimentRequest request, RunStore store,
    RunQueue queue, AgentGroup agents, EmulatorLab lab, CancellationToken token) =>
{
    var baseline = store.Get(id, includeTelemetry: false);
    return baseline is null ? Results.NotFound() :
        await lab.StartExperimentAsync(baseline, request.Parameter, agents.Count, store, queue, token);
});

app.MapGet("/runs/{id:guid}/steps/{index:int}/samples", (Guid id, int index, RunStore store) =>
    index > 0 && store.GetRequestSamples(id, index) is { } samples ? Results.Ok(samples) : Results.NotFound());

app.MapPost("/runs/{id:guid}/stop", async (Guid id, RunExecutor executor, CancellationToken cancellationToken) =>
{
    var (outcome, run) = await executor.StopAsync(id, cancellationToken);
    return outcome switch
    {
        StopOutcome.NotFound => Results.NotFound(),
        StopOutcome.AlreadyFinished => Results.Problem(
            statusCode: StatusCodes.Status409Conflict,
            detail: $"Прогон уже завершён со статусом {StatusName(run!.Status)}, остановка не нужна"),
        StopOutcome.Pending => Results.Accepted($"/runs/{id}", run),
        _ => Results.Ok(run),
    };
});

app.MapInvestigations();
app.Run();

static string StatusName(RunStatus status) => JsonNamingPolicy.SnakeCaseLower.ConvertName(status.ToString());

internal sealed record ExperimentRequest(string? Parameter);
