using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace Bendmark.Coordinator;

public sealed partial class RunStore
{
    private static Run[] Controls(SqliteConnection connection, Guid baseline)
    {
        var ids = Scalar<string?>(connection, "SELECT run_ids FROM investigations WHERE baseline_id = $id",
            ("$id", baseline.ToString()));
        return ids is null ? [] : JsonSerializer.Deserialize<Guid[]>(ids, Json)!
            .Select(id => Load(connection, id)!).ToArray();
    }

    internal Run[] InvestigationRuns(Guid baseline)
    {
        lock (_gate)
        {
            using var connection = Open();
            return Controls(connection, baseline);
        }
    }

    internal Run[]? StartInvestigation(Guid baseline, Scenario[] checks, int agents, RunQueue queue)
    {
        lock (_gate)
        {
            using var connection = Open();
            if (Controls(connection, baseline).Any(r => r.Status is RunStatus.Created or RunStatus.Running))
                return null;

            var runs = checks.Select(s => new Run { Id = Guid.NewGuid(), Scenario = s, AgentCount = agents }).ToArray();
            // The common queue only sees the group after all rows and their association are durable.
            Execute(connection, "BEGIN IMMEDIATE");
            try
            {
                foreach (var run in runs)
                    InsertRun(connection, run);
                Execute(connection, """
                    INSERT INTO investigations (baseline_id, run_ids) VALUES ($id, $runs)
                    ON CONFLICT(baseline_id) DO UPDATE SET run_ids = excluded.run_ids
                    """, ("$id", baseline.ToString()), ("$runs", Serialize(runs.Select(r => r.Id).ToArray())));
                Execute(connection, "COMMIT");
            }
            catch
            {
                Execute(connection, "ROLLBACK");
                throw;
            }
            foreach (var run in runs)
                queue.Enqueue(run.Id);
            return runs;
        }
    }
}
