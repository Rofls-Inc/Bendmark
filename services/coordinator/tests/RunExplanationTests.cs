using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Bendmark.Coordinator.Tests;

public sealed class RunExplanationTests
{
    private static Guid SaveSlowRun(RunStore store)
    {
        var original = store.Create(new Scenario
        {
            Name = "do-not-export",
            Target = new Target { Method = "GET", Url = "http://abstock-slow:8081/" },
            Steps = [new Step { TargetRps = 12, DurationSeconds = 5 }],
        });
        Assert.NotNull(store.TryStart(original.Id));
        Assert.True(store.AddStep(original.Id, Sample(12, 750)));
        Assert.True(store.TryFinish(original.Id, RunStatus.Completed, null, null));
        return original.Id;
    }

    private static StepResultDto Sample(double rate, double p99) => StepResultDto.Create(
        1, rate, 5, (ulong)(rate * 5), rate, new LatencyDto { P50 = 2, P90 = 3, P99 = p99 }, 0, 0);

    [Theory]
    [InlineData(800, "Есть признаки влияния прокси")]
    [InlineData(5, "Результат неустойчив")]
    public async Task Investigation_checks_repeatability_before_attributing_delay(double final, string verdict)
    {
        using var provider = new OpenAiStub(async request =>
        {
            var input = (await request.Content!.ReadFromJsonAsync<JsonElement>()).GetProperty("input").GetString()!;
            Assert.DoesNotContain("do-not-export", input);
            Assert.DoesNotContain("http://", input);
            Assert.Equal(5, JsonSerializer.Deserialize<JsonElement>(input).GetProperty("checks").GetArrayLength());
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = JsonContent.Create(new { status = "completed", output = new[] {
                    new { type = "message", content = new[] { new { type = "output_text", text = "Сравните повторы" } } }
                } }),
            };
        });
        await using var factory = NewFactory();
        await using var host = WithProvider(factory, provider);
        using var client = host.CreateClient();
        var id = SaveSlowRun(host.Services.GetRequiredService<RunStore>());
        var path = $"/runs/{id}/investigation";
        using var start = await client.PostAsJsonAsync(path, new { });
        Assert.Equal(HttpStatusCode.Accepted, start.StatusCode);
        var probes = (await Api.ReadJsonAsync(start)).GetProperty("probes");
        foreach (var sample in new[] { Sample(12, 800), Sample(6, 750), Sample(12, 5), Sample(12, final) })
        {
            factory.Agent.SendStep(sample);
            factory.Agent.Finish();
        }
        await Api.WaitForStatusAsync(client, probes[4].GetProperty("run_id").GetGuid(), "completed");
        Assert.Equal("http://abstock:8080/", factory.Agent.Scenarios.ElementAt(2).Target!.Url);
        Assert.Equal(6, factory.Agent.Scenarios.ElementAt(1).Steps![0].TargetRps);
        var result = await client.GetFromJsonAsync<JsonElement>(path);
        Assert.Equal(verdict, result.GetProperty("verdict").GetString());
        Assert.Equal(0, provider.Calls);
        using var answer = await client.PostAsJsonAsync(path + "/explanation", new { });
        Assert.Equal("Сравните повторы", (await Api.ReadJsonAsync(answer)).GetProperty("text").GetString());
    }

    [Fact]
    public async Task Investigation_rejects_replays_of_private_targets_and_cancels_the_whole_group()
    {
        await using var factory = NewFactory();
        using var client = factory.CreateClient();
        var store = factory.Services.GetRequiredService<RunStore>();
        var invalid = SaveReport(store);
        using var refused = await client.PostAsJsonAsync($"/runs/{invalid}/investigation", new { });
        Assert.Equal(HttpStatusCode.Conflict, refused.StatusCode);
        var path = $"/runs/{SaveSlowRun(store)}/investigation";
        using var started = await client.PostAsJsonAsync(path, new { });
        await factory.Agent.WaitStartedAsync();
        using var duplicate = await client.PostAsJsonAsync(path, new { });
        Assert.Equal(HttpStatusCode.Conflict, duplicate.StatusCode);
        using var stopped = await client.PostAsJsonAsync(path + "/stop", new { });
        Assert.Equal(HttpStatusCode.Accepted, stopped.StatusCode);
        var result = await client.GetFromJsonAsync<JsonElement>(path);
        Assert.Equal("aborted", result.GetProperty("status").GetString());
        Assert.Single(factory.Agent.RunCalls);
    }

    [Theory]
    [InlineData("workers", 3, 6, 14)]
    [InlineData("queue_size", 2, 4, 20)]
    public async Task Experiment_changes_only_the_selected_setting_and_reuses_the_original_scenario(
        string parameter, int before, int after, double threshold)
    {
        var emulator = WebApplication.CreateSlimBuilder();
        emulator.WebHost.UseUrls("http://127.0.0.1:0");
        await using var control = emulator.Build();
        var original = JsonSerializer.SerializeToElement(new { mode = "saturation", workers = 3, queue_size = 2, seed = "7" });
        var settings = original;
        control.MapGet("/config", () => Results.Ok(new { settings, capacity_rps = 12 }));
        control.MapPut("/config", (JsonElement desired) =>
        {
            settings = desired.Clone();
            return Results.Ok(new { settings, capacity_rps = settings.GetProperty("workers").GetInt32() * 4 });
        });
        await control.StartAsync();
        var origin = control.Urls.Single();

        using var provider = new OpenAiStub(async request =>
        {
            var body = await request.Content!.ReadFromJsonAsync<JsonElement>();
            using var input = JsonDocument.Parse(body.GetProperty("input").GetString()!);
            var options = input.RootElement.GetProperty("experiment_options");
            Assert.Equal(2, options.GetArrayLength());
            return ModelAnswer("""{"step_index":1,"metric":"error_rate_percent"}""", experimentParameter: parameter);
        });
        await using var factory = NewFactory();
        factory.Settings["Emulator:Origin"] = origin;
        await using var host = WithProvider(factory, provider);
        using var client = host.CreateClient();
        var store = host.Services.GetRequiredService<RunStore>();
        var scenario = new Scenario
        {
            Name = "Насыщение",
            Target = new Target { Url = origin + "/work", Method = "GET" },
            Steps = [new Step { TargetRps = 18, DurationSeconds = 10 }],
        };
        var baseline = store.Create(scenario, emulatorConfiguration: new(original, 12));
        Assert.NotNull(store.TryStart(baseline.Id));
        Assert.True(store.AddStep(baseline.Id, StepResultDto.Create(1, 18, 10, 180, 18,
            new LatencyDto { P50 = 250, P90 = 500, P99 = 800 }, 72, 0, 100)));
        Assert.True(store.TryFinish(baseline.Id, RunStatus.Completed, null, new Analysis
        {
            Status = AnalysisStatus.Found,
            FailedStepIndex = 1,
            AnalyzedSteps = 1,
            Reasons = [],
            Message = "Насыщение",
        }));

        using var explanation = await Explain(client, baseline.Id);
        Assert.Equal(HttpStatusCode.OK, explanation.StatusCode);
        var plan = (await Api.ReadJsonAsync(explanation)).GetProperty("experiment_plan");
        Assert.Equal(parameter, plan.GetProperty("parameter").GetString());
        Assert.Equal(before, plan.GetProperty("before").GetInt32());
        Assert.Equal(after, plan.GetProperty("after").GetInt32());
        Assert.Equal(threshold, plan.GetProperty("threshold").GetDouble());
        Assert.True(JsonElement.DeepEquals(original, settings));

        var endpoint = $"/runs/{baseline.Id}/experiment";
        using var invalid = await client.PostAsJsonAsync(endpoint, new { parameter = "mode" });
        Assert.Equal(HttpStatusCode.Conflict, invalid.StatusCode);
        Assert.True(JsonElement.DeepEquals(original, settings));

        using var started = await client.PostAsJsonAsync(endpoint, new { parameter });
        Assert.Equal(HttpStatusCode.Created, started.StatusCode);
        var repeatId = (await Api.ReadJsonAsync(started)).GetProperty("id").GetGuid();
        Assert.Equal(repeatId, await factory.Agent.WaitStartedAsync());
        var repeated = store.Get(repeatId)!;
        Assert.Equal(scenario.Target, repeated.Scenario.Target);
        Assert.Equal(scenario.Steps, repeated.Scenario.Steps);
        Assert.Equal(baseline.Id, repeated.Experiment!.BaselineId);
        Assert.Equal(parameter, repeated.Experiment.Plan.Parameter);
        Assert.Equal(after, repeated.EmulatorConfiguration!.Settings.GetProperty(parameter).GetInt32());
        foreach (var property in original.EnumerateObject().Where(property => property.Name != parameter))
            Assert.True(JsonElement.DeepEquals(property.Value, settings.GetProperty(property.Name)));

        using var busy = await client.PostAsJsonAsync(endpoint, new { parameter });
        Assert.Equal(HttpStatusCode.Conflict, busy.StatusCode);
        factory.Agent.SendStep(StepResultDto.Create(1, 18, 10, 180, 18,
            new LatencyDto { P50 = 250, P90 = 253, P99 = 255 }, 0, 0, 174));
        factory.Agent.Finish();
        await Api.WaitForStatusAsync(client, repeatId, "completed");
        using var stale = await client.PostAsJsonAsync(endpoint, new { parameter });
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
    }

    [Fact]
    public async Task Generated_facts_resolve_to_saved_measurements_and_the_request_excludes_target_secrets()
    {
        using var provider = new OpenAiStub(async request =>
        {
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal("https://api.openai.com/v1/responses", request.RequestUri!.AbsoluteUri);
            Assert.Equal("Bearer test-key", request.Headers.Authorization?.ToString());

            var body = await request.Content!.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("gpt-4.1-mini", body.GetProperty("model").GetString());
            Assert.False(body.GetProperty("store").GetBoolean());
            Assert.True(body.GetProperty("text").GetProperty("format").GetProperty("strict").GetBoolean());
            var input = body.GetProperty("input").GetString()!;
            Assert.DoesNotContain("private", input);
            using var document = JsonDocument.Parse(input);
            var data = document.RootElement;
            Assert.Equal("POST", data.GetProperty("method").GetString());
            Assert.Equal(3, data.GetProperty("agent_count").GetInt32());
            Assert.Equal(7, data.GetProperty("planned_steps").GetInt32());
            Assert.Equal("completed", data.GetProperty("status").GetString());
            Assert.Equal(812, data.GetProperty("steps")[6].GetProperty("latency_ms").GetProperty("p99").GetDouble());
            Assert.Equal(0UL, data.GetProperty("steps")[6].GetProperty("skipped_count").GetUInt64());
            var analysis = data.GetProperty("analysis");
            Assert.Equal("found", analysis.GetProperty("status").GetString());
            Assert.False(analysis.GetProperty("limit_confirmed").GetBoolean());
            Assert.Equal("slow_responses", analysis.GetProperty("diagnosis").GetProperty("cause").GetString());
            return ModelAnswer("""{"step_index":7,"metric":"p99_ms"},{"step_index":7,"metric":"error_rate_percent"}""");
        });
        await using var factory = NewFactory();
        await using var host = WithProvider(factory, provider);
        using var client = host.CreateClient();
        var id = SaveReport(host.Services.GetRequiredService<RunStore>());

        Assert.Equal("found", (await Api.GetRunAsync(client, id)).GetProperty("analysis").GetProperty("status").GetString());
        Assert.Equal(0, provider.Calls);
        using var response = await Explain(client, id);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var explanation = await Api.ReadJsonAsync(response);
        Assert.Equal("Ответы замедляются под нагрузкой.", explanation.GetProperty("hypothesis").GetString());
        var facts = explanation.GetProperty("facts");
        Assert.Equal(2, facts.GetArrayLength());
        Assert.Equal(7, facts[0].GetProperty("step_index").GetInt32());
        Assert.Equal(400, facts[0].GetProperty("target_rps").GetDouble());
        Assert.Equal(812, facts[0].GetProperty("value").GetDouble());
        Assert.Equal(2.4, facts[1].GetProperty("value").GetDouble());
        Assert.Equal("Повторите ступень со сбором длины очереди.", explanation.GetProperty("experiment").GetString());
        Assert.Equal(1, provider.Calls);
    }

    [Theory]
    [InlineData("""{"step_index":99,"metric":"p99_ms"}""")]
    [InlineData("""{"step_index":8,"metric":"p99_ms"}""")]
    public async Task Unverifiable_model_facts_do_not_replace_the_saved_report(string facts)
    {
        using var provider = new OpenAiStub(_ => Task.FromResult(ModelAnswer(facts)));
        await using var factory = NewFactory();
        await using var host = WithProvider(factory, provider);
        using var client = host.CreateClient();
        var id = SaveReport(host.Services.GetRequiredService<RunStore>(), addSkippedStep: true);

        using var response = await Explain(client, id);
        Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode);
        var run = await Api.GetRunAsync(client, id);
        Assert.Equal("completed", Api.Status(run));
        Assert.Equal(8, Api.StepCount(run));
        Assert.Equal("found", run.GetProperty("analysis").GetProperty("status").GetString());
        using var result = await client.GetAsync($"/runs/{id}/result");
        Assert.Equal(HttpStatusCode.OK, result.StatusCode);
    }

    [Theory]
    [InlineData("completed", "refusal")]
    [InlineData("incomplete", "output_text")]
    public async Task Unusable_openai_responses_are_reported_as_gateway_errors(string status, string type)
    {
        using var provider = new OpenAiStub(_ => Task.FromResult(ModelAnswer(
            """{"step_index":7,"metric":"p99_ms"}""", status, type)));
        await using var factory = NewFactory();
        await using var host = WithProvider(factory, provider);
        using var client = host.CreateClient();
        var id = SaveReport(host.Services.GetRequiredService<RunStore>());

        using var response = await Explain(client, id);
        Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode);
    }

    [Fact]
    public async Task OpenAi_is_not_called_without_configuration_or_before_the_report_is_ready()
    {
        using var provider = new OpenAiStub(_ => throw new InvalidOperationException("OpenAI must not be called"));
        await using var factory = NewFactory(key: "");
        await using var host = WithProvider(factory, provider);
        using var client = host.CreateClient();
        var store = host.Services.GetRequiredService<RunStore>();
        var ready = SaveReport(store);
        var queued = store.Create(new Scenario { Name = "queued" }).Id;

        using var missingKey = await Explain(client, ready);
        using var noAnalysis = await Explain(client, queued);
        using var notFound = await Explain(client, Guid.NewGuid());
        using var noJson = await client.PostAsync($"/runs/{ready}/explanation", content: null);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, missingKey.StatusCode);
        Assert.Equal(HttpStatusCode.Conflict, noAnalysis.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, notFound.StatusCode);
        Assert.Equal(HttpStatusCode.UnsupportedMediaType, noJson.StatusCode);
        Assert.Equal("completed", Api.Status(await Api.GetRunAsync(client, ready)));
        Assert.Equal(0, provider.Calls);
    }

    [Fact]
    public async Task Similar_analyses_are_ranked_cached_and_linked_to_their_reports()
    {
        using var embeddings = new OpenAiStub(async request =>
        {
            Assert.Equal("https://api.openai.com/v1/embeddings", request.RequestUri!.AbsoluteUri);
            Assert.Equal("Bearer test-key", request.Headers.Authorization?.ToString());
            var body = await request.Content!.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("text-embedding-3-small", body.GetProperty("model").GetString());
            var documents = body.GetProperty("input").EnumerateArray().Select(item => item.GetString()!).ToArray();
            Assert.Equal(4, documents.Length);
            Assert.All(documents, document => Assert.DoesNotContain("private", document));
            var data = documents.Select((document, index) =>
            {
                using var profile = JsonDocument.Parse(document);
                var p99 = FailureP99(profile.RootElement);
                var vector = new float[body.GetProperty("dimensions").GetInt32()];
                (vector[0], vector[1]) = p99 switch
                {
                    5000 => (1f, 0f),
                    600 => (0.98f, 0.1f),
                    812 => (0.8f, 0.6f),
                    18 => (0f, 1f),
                    _ => throw new InvalidOperationException($"Неожиданная ступень с p99 {p99}"),
                };
                return new { index, embedding = vector };
            }).Reverse().ToArray();
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(new { data }) };
        });
        using var provider = new OpenAiStub(async request =>
        {
            var body = await request.Content!.ReadFromJsonAsync<JsonElement>();
            using var input = JsonDocument.Parse(body.GetProperty("input").GetString()!);
            var reports = input.RootElement.GetProperty("similar_reports");
            Assert.Equal(new[] { 600d, 812d }, reports.EnumerateArray().Select(FailureP99));
            Assert.Equal(1900, reports[0].GetProperty("confirmation_step").GetProperty("latency_ms").GetProperty("p99").GetDouble());
            Assert.Equal(JsonValueKind.Null, reports[1].GetProperty("confirmation_step").ValueKind);
            return ModelAnswer("""{"step_index":4,"metric":"p99_ms"}""");
        });
        await using var factory = NewFactory();
        await using var host = WithProvider(factory, provider, embeddings);
        using var client = host.CreateClient();
        var store = host.Services.GetRequiredService<RunStore>();
        SaveFixtureReport(store, "latency-jump", 3, DiagnosisCause.SlowResponses);
        SaveFixtureReport(store, "latency-jump", 3, DiagnosisCause.SlowResponses);
        var closest = SaveFixtureReport(store, "latency-jump", 3, DiagnosisCause.SlowResponses);
        var relevant = SaveReport(store);
        SaveFixtureReport(store, "inconclusive", 3, DiagnosisCause.Inconclusive);
        SaveFixtureReport(store, "rejecting", 3, DiagnosisCause.Rejecting);
        var query = SaveFixtureReport(store, "slow-responses", 4, DiagnosisCause.SlowResponses);
        SaveFixtureReport(store, "latency-jump", 3, DiagnosisCause.SlowResponses);

        Assert.Equal("found", (await Api.GetRunAsync(client, query)).GetProperty("analysis").GetProperty("status").GetString());
        Assert.Equal(0, embeddings.Calls);
        for (var i = 0; i < 2; i++)
        {
            using var response = await Explain(client, query);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var result = await Api.ReadJsonAsync(response);
            Assert.Equal(5000, result.GetProperty("facts")[0].GetProperty("value").GetDouble());
            var sources = result.GetProperty("sources");
            Assert.Equal(new[] { closest, relevant }, sources.EnumerateArray().Select(source => source.GetProperty("run_id").GetGuid()));
            Assert.Equal("private-latency-jump", sources[0].GetProperty("scenario_name").GetString());
            Assert.Equal("latency-jump", sources[0].GetProperty("summary").GetString());
        }
        Assert.Equal("found", (await Api.GetRunAsync(client, closest)).GetProperty("analysis").GetProperty("status").GetString());
        Assert.Equal(1, embeddings.Calls);
        Assert.Equal(2, provider.Calls);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Unavailable_or_invalid_embeddings_do_not_block_explanation(bool invalidResponse)
    {
        using var embeddings = new OpenAiStub(_ => Task.FromResult(invalidResponse
            ? new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(new { data = Array.Empty<object>() }) }
            : new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)));
        using var provider = new OpenAiStub(async request =>
        {
            var body = await request.Content!.ReadFromJsonAsync<JsonElement>();
            using var input = JsonDocument.Parse(body.GetProperty("input").GetString()!);
            Assert.Equal(0, input.RootElement.GetProperty("similar_reports").GetArrayLength());
            return ModelAnswer("""{"step_index":7,"metric":"p99_ms"}""");
        });
        await using var factory = NewFactory();
        await using var host = WithProvider(factory, provider, embeddings);
        using var client = host.CreateClient();
        var store = host.Services.GetRequiredService<RunStore>();
        SaveFixtureReport(store, "latency-jump", 3, DiagnosisCause.SlowResponses);
        var query = SaveReport(store);

        using var response = await Explain(client, query);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(0, (await Api.ReadJsonAsync(response)).GetProperty("sources").GetArrayLength());
        Assert.Equal(1, embeddings.Calls);
    }

    private static double FailureP99(JsonElement report) =>
        report.GetProperty("first_failure").GetProperty("latency_ms").GetProperty("p99").GetDouble();

    private static Guid SaveFixtureReport(RunStore store, string fixtureName, uint failedStepIndex, DiagnosisCause cause)
    {
        using var fixture = JsonDocument.Parse(TestData.Read("results", $"{fixtureName}.json"));
        var steps = fixture.RootElement.GetProperty("steps").EnumerateArray().Select(TestData.StepFromJson).ToArray();
        var run = store.Create(new Scenario { Name = $"private-{fixtureName}" });
        Assert.NotNull(store.TryStart(run.Id));
        foreach (var step in steps)
            Assert.True(store.AddStep(run.Id, step));
        var previous = steps.Single(step => step.Index == failedStepIndex - 1);
        var limit = new LimitResult(true, previous.TargetRps, failedStepIndex, [], Confirmed: true,
            Diagnosis: new Diagnosis { Status = DiagnosisStatus.Diagnosed, Cause = cause, Explanation = fixtureName });
        var analysis = AnalysisPlan.For(RunStatus.Completed, steps)!.FromLimit(limit);
        Assert.True(store.TryFinish(run.Id, RunStatus.Completed, null, analysis));
        return run.Id;
    }

    private static CoordinatorFactory NewFactory(string key = "test-key") =>
        new() { Settings = { ["OPENAI_API_KEY"] = key, ["OPENAI_MODEL"] = "" } };

    private static WebApplicationFactory<Program> WithProvider(
        CoordinatorFactory factory, OpenAiStub provider, OpenAiStub? embeddings = null) =>
        factory.WithWebHostBuilder(builder => builder.ConfigureTestServices(services =>
        {
            services.AddHttpClient<RunExplanationClient>().ConfigurePrimaryHttpMessageHandler(() => provider);
            services.AddHttpClient<RunEmbeddingSearch>().ConfigurePrimaryHttpMessageHandler(() =>
                embeddings ?? new OpenAiStub(_ => throw new InvalidOperationException("Embeddings must not be requested")));
        }));

    private static Task<HttpResponseMessage> Explain(HttpClient client, Guid id) =>
        client.PostAsJsonAsync($"/runs/{id}/explanation", new { });

    private static Guid SaveReport(RunStore store, bool addSkippedStep = false)
    {
        using var fixture = JsonDocument.Parse(TestData.Read("results", "limit-found.json"));
        var steps = fixture.RootElement.GetProperty("steps").EnumerateArray().Select(TestData.StepFromJson).ToList();
        if (addSkippedStep)
            steps.Add(TestData.Step(8, targetRps: 450, skippedCount: 50));

        var run = store.Create(new Scenario
        {
            Name = "private-name",
            Target = new Target
            {
                Url = "https://private-host/?token=private-query",
                Method = "POST",
                Headers = new() { ["Authorization"] = "private-header" },
                Body = "private-body",
            },
            Steps = steps.Select(step => new Step
            {
                TargetRps = step.TargetRps,
                DurationSeconds = step.DurationSeconds,
            }).ToList(),
        }, agentCount: 3);
        Assert.NotNull(store.TryStart(run.Id));
        foreach (var step in steps)
            Assert.True(store.AddStep(run.Id, step));
        Assert.True(store.TryFinish(run.Id, RunStatus.Completed, null, new Analysis
        {
            Status = AnalysisStatus.Found,
            LimitRps = 350,
            FailedStepIndex = 7,
            LimitConfirmed = false,
            AnalyzedSteps = 7,
            Reasons = ["На ступени 7 выросли p99 и доля ошибок"],
            Message = "Предел не подтверждён",
            Diagnosis = new Diagnosis
            {
                Status = DiagnosisStatus.Diagnosed,
                Cause = DiagnosisCause.SlowResponses,
                Confidence = DiagnosisConfidence.Low,
                Explanation = "Ответы замедляются под нагрузкой",
            },
        }));
        return run.Id;
    }

    private static HttpResponseMessage ModelAnswer(string facts, string status = "completed", string type = "output_text",
        string experimentParameter = "none") =>
        new(HttpStatusCode.OK)
        {
            Content = JsonContent.Create(new
            {
                status,
                output = new[]
                {
                    new { type = "message", content = new[]
                    {
                        new
                        {
                            type,
                            text = $$"""
                                {"hypothesis":"Ответы замедляются под нагрузкой.","facts":[{{facts}}],"experiment":"Повторите ступень со сбором длины очереди.","experiment_parameter":"{{experimentParameter}}"}
                                """,
                        },
                    } },
                },
            }),
        };

    private sealed class OpenAiStub(Func<HttpRequestMessage, Task<HttpResponseMessage>> send) : HttpMessageHandler
    {
        public int Calls { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Calls++;
            return send(request);
        }
    }
}
