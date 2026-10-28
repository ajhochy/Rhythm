import Database from "better-sqlite3";
import { beforeEach, describe, expect, test } from "vitest";
import { setDb } from "../database/db";
import { runMigrations } from "../database/migrations";
import type { AutomationSignal } from "../models/automation_signal";
import { AutomationRulesRepository } from "../repositories/automation_rules_repository";
import { TasksRepository } from "../repositories/tasks_repository";
import { UsersRepository } from "../repositories/users_repository";
import { AutomationEngineService } from "../services/automation_engine_service";

// Regression caught: the Automations builder stores the Target day the person typed ("thursday"),
// but the engine read it with Number() and silently scheduled Monday; a numeric 7 (ISO Sunday)
// never matched getUTCDay() and spun the API's event loop forever.
function dueSignal(id: string, dueDate: string): AutomationSignal {
  const at = `${dueDate}T00:00:00.000Z`;
  return {
    id, provider: "rhythm", signalType: "task_due", externalId: id, dedupeKey: `rhythm:task_due:${id}`,
    occurredAt: at, syncedAt: at, sourceAccountId: null, sourceLabel: "Rhythm",
    payload: { title: `Seed ${id}`, dueDate, daysUntilDue: 1 }, createdAt: at, updatedAt: at,
  };
}

describe("auto_schedule targetDay", () => {
  beforeEach(() => {
    const db = new Database(":memory:");
    runMigrations(db);
    setDb(db);
  });

  test.each([
    ["thursday", "2026-04-09"],
    ["Thu", "2026-04-09"],
    ["4", "2026-04-09"],
    [7, "2026-04-12"],
    [undefined, "2026-04-06"],
    ["someday", null],
    [12, null],
  ])("targetDay %j schedules %s for a Monday 2026-04-06 due date", async (targetDay, expected) => {
    const owner = new UsersRepository().create({ name: "Owner", email: "owner@church.test" });
    const rule = new AutomationRulesRepository().create({
      name: "Auto-schedule", source: "rhythm", triggerKey: "rhythm.task_due",
      actionType: "auto_schedule", ownerId: owner.id,
      actionConfig: { titleTemplate: "Scheduled {{title}}", ...(targetDay === undefined ? {} : { targetDay }) },
    });
    const result = await new AutomationEngineService().evaluateSignals("rhythm", [dueSignal("t1", "2026-04-06")]);
    expect(result).toMatchObject({ matchedRules: 1, executedActions: 1 });
    const task = new TasksRepository().findBySource("automation_rule", `${rule.id}:rhythm:task_due:t1`);
    expect(task).toMatchObject({ title: "Scheduled Seed t1", dueDate: "2026-04-06", scheduledDate: expected });
  }, 5_000);
});
