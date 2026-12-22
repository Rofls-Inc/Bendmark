using System.Net;
using System.Text;
using System.Text.Json;
using Xunit;

namespace Bendmark.Coordinator.Tests;

public sealed class AgentPoolTests
{
    [Fact]
    public async Task Calibration_uses_local_target_and_recommends_smallest_passing_pool_without_changing_selection()
    {
        await using var factory = new CoordinatorFactory { AgentCount = 2,
            Settings = new() { ["AgentPool:CalibrationEnabled"] = "true" } };
        using var client = factory.CreateClient();
        using var start = await client.PostAsync("/agents/calibration", new StringContent("{\"rate\":120}", Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.Accepted, start.StatusCode);
        var first = await factory.Agent.WaitStartedAsync();
        Assert.Equal("http://coordinator:5080/agents/calibration-target", factory.Agent.Scenarios.Last().Target!.Url);
        Send(factory.Agent, 1);
        var second = await factory.Agent.WaitStartedAsync();
        Assert.NotEqual(first, second);
        Assert.Equal(second, await factory.Agents[1].WaitStartedAsync());
        Send(factory.Agent, 2);
        Send(factory.Agents[1], 2);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (true)
        {
            using var response = await client.GetAsync("/agents", timeout.Token);
            using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(timeout.Token));
            var state = json.RootElement.GetProperty("calibration");
            if (state.GetProperty("status").GetString() == "completed")
            {
                Assert.Equal(1, state.GetProperty("recommended").GetInt32());
                Assert.Equal(2, json.RootElement.GetProperty("selected").GetInt32());
                Assert.Equal(2, state.GetProperty("results").GetArrayLength());
                break;
            }
            await Task.Delay(100, timeout.Token);
        }
    }

    private static void Send(FakeAgentRunner agent, int count)
    {
        for (uint step = 1; step <= 2; step++)
        {
            var rate = step * 60.0 / count;
            var requests = (ulong)(rate * 4);
            agent.SendStep(StepResultDto.Create(step, rate, 4, requests, rate,
                new LatencyDto { P50 = 2, P90 = 5, P99 = 10 }, 0, 0, requests));
        }
        agent.Finish();
    }
}
