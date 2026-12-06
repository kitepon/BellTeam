using System.Text.Json;

namespace BellTeam.Core;

// The live-seat memory budget (GET/PATCH /api/settings/memoryBudget) and the container's real memory limit applied through the container updater
// (GET /api/settings/memoryBudget/container, POST .../apply-container, GET .../apply-container/{requestId}). Owner only; docs/architecture/modules/execution/memory-budget.md.
// Ranges are the server's (src/usage/memory-budget-settings.mjs, src/container-memory-control.mjs); the server stays the judge, this only keeps the screen from sending what it will refuse.
public sealed record MemoryBudgetValues(double? LimitGb, int SoftPercent, int HoldPercent, int IdleMinutes)
{
    public static MemoryBudgetValues Defaults => new(null, 55, 70, 10);
    // null: the values can be sent.
    public string? Problem() =>
        LimitGb is { } limit && !(limit >= 1 && limit <= 1024) ? CoreStrings.MemoryBudget_Problem_Limit
        : SoftPercent is < 10 or > 95 ? CoreStrings.MemoryBudget_Problem_Soft
        : HoldPercent is < 15 or > 99 ? CoreStrings.MemoryBudget_Problem_Hold
        : SoftPercent >= HoldPercent ? CoreStrings.MemoryBudget_Problem_Order
        : IdleMinutes is < 1 or > 1440 ? CoreStrings.MemoryBudget_Problem_Idle
        : null;
}

// Revision is null until the first save; the first save sends expectedRevision: null explicitly.
public sealed record MemoryBudgetRecord(string? Revision, MemoryBudgetValues Settings)
{
    public Dictionary<string, object?> UpdateBody(MemoryBudgetValues draft) => new() { ["expectedRevision"] = Revision, ["limitGb"] = draft.LimitGb, ["softPercent"] = draft.SoftPercent, ["holdPercent"] = draft.HoldPercent, ["idleMinutes"] = draft.IdleMinutes };
}
public sealed record MemoryBudgetResponse { public required MemoryBudgetRecord MemoryBudget { get; init; } }

// One container memory change as the updater reports it. Phase: preparing, applying, completed, failed. Rollback: not_needed, succeeded, failed, unavailable. Error is a code.
public sealed record ContainerMemoryOperation(string RequestId, string Phase, string Execution, string Verification, string Rollback, string? Error, double? LimitGb, long? LimitBytes, string? UpdatedAt)
{
    public bool Finished => Phase is "completed" or "failed";
    public string PhaseText => Phase switch
    {
        "preparing" => CoreStrings.ContainerMemory_Phase_Preparing,
        "applying" => CoreStrings.ContainerMemory_Phase_Applying,
        "completed" => CoreStrings.ContainerMemory_Phase_Completed,
        "failed" => CoreStrings.ContainerMemory_Phase_Failed,
        _ => CoreStrings.ContainerMemory_Phase_Unknown(Phase)
    };
    // Only a failed change says what happened to the old limit; null when there is nothing to add.
    public string? RollbackText => Phase != "failed" ? null : Rollback switch
    {
        "succeeded" => CoreStrings.ContainerMemory_Rollback_Succeeded,
        "failed" => CoreStrings.ContainerMemory_Rollback_Failed,
        "unavailable" => CoreStrings.ContainerMemory_Rollback_Unavailable,
        _ => null
    };
}
public sealed record ContainerMemoryOperationResponse { public ContainerMemoryOperation? Operation { get; init; } }

// Supported false: the server cannot change its container's limit (reason is a code); ContainerLimitBytes is then only what the container reports for itself. Max is null when unknown.
public sealed record ContainerMemoryInfo(bool Supported, string? Reason, long? HostTotalBytes, long? ContainerLimitBytes, double MinGb, double? MaxGb, ContainerMemoryOperation? Operation)
{
    // Pending: a change is still running (or its record could not be read yet), so another one must not start.
    public bool Busy => Operation is { Finished: false };
    // limitGb null means no limit. null: the value can be applied.
    public string? Problem(double? limitGb) =>
        limitGb is null ? null
        : limitGb < MinGb || (MaxGb is { } max && limitGb > max) ? CoreStrings.ContainerMemory_Problem_Limit(MinGb, MaxGb is { } top ? top.ToString("0.##") : "…")
        : null;
    public static Dictionary<string, object?> ApplyBody(double? limitGb, string requestId) => new() { ["limitGb"] = limitGb, ["confirmContainerRestart"] = true, ["requestId"] = requestId };
}
public sealed record ContainerMemoryResponse { public required ContainerMemoryInfo Container { get; init; } }
