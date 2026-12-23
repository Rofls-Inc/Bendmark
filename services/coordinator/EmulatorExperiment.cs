using System.Text.Json;

namespace Bendmark.Coordinator;

public sealed record EmulatorExperimentPlan(
    string Parameter, int Before, int After, uint StepIndex, double TargetRps,
    string Metric, double BaselineValue, double Threshold)
{
    public const string Workers = "workers";
    public const string QueueSize = "queue_size";

    internal static IReadOnlyList<EmulatorExperimentPlan> Options(Run run)
    {
        if (run.Status != RunStatus.Completed || run.Analysis is not { Status: AnalysisStatus.Found } analysis ||
            run.EmulatorConfiguration is not { } config || config.CapacityRps <= 0 ||
            config.Settings is not { ValueKind: JsonValueKind.Object } settings ||
            !settings.TryGetProperty("mode", out var mode) || mode.ValueKind != JsonValueKind.String)
            return [];

        var steps = run.Steps.Take(analysis.AnalyzedSteps)
            .Where(step => step.RequestCount > 0 && step.SkippedCount == 0 && step.TargetRps > config.CapacityRps)
            .OrderByDescending(step => step.Index == analysis.FailedStepIndex)
            .ThenByDescending(step => step.Index)
            .ToArray();
        var plans = new List<EmulatorExperimentPlan>(2);

        if (ReadSize(settings, Workers) is > 0 and <= int.MaxValue / 2 and var workers &&
            steps.FirstOrDefault(step => step.SuccessfulRpsInStep is { } rate && step.TargetRps - rate >= 1)
                is { SuccessfulRpsInStep: { } baseline } workerStep)
            plans.Add(new(Workers, workers, workers * 2, workerStep.Index, workerStep.TargetRps,
                "successful_rps_in_step", baseline, Math.Round((baseline + workerStep.TargetRps) / 2, 2)));

        if (mode.GetString() == "saturation" &&
            ReadSize(settings, QueueSize) is > 0 and <= int.MaxValue / 2 and var queue &&
            steps.FirstOrDefault(step => step.Errors.RatePercent >= 2) is { } queueStep)
            plans.Add(new(QueueSize, queue, queue * 2, queueStep.Index, queueStep.TargetRps,
                "error_rate_percent", queueStep.Errors.RatePercent, Math.Round(queueStep.Errors.RatePercent / 2, 2)));

        return plans;
    }

    private static int ReadSize(JsonElement settings, string key) =>
        settings.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.Number &&
        value.TryGetInt32(out var number) ? number : 0;
}

public sealed record RunExperiment(Guid BaselineId, EmulatorExperimentPlan Plan);
