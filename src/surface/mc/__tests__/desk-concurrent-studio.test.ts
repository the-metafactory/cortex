import { expect, test } from "bun:test";
import type { DeskView, MyDayView } from "../../../desk-api";
import { handleGetDesk } from "../api/desk";
import { handleGetDeskStudio } from "../api/desk-studio";
import { acquireStudioLock } from "../desk/studio/write-lock";
import { syncStudioBalance } from "../desk/studio-my-day";
import { balanceSyncFixture, SYNC_NOW } from "./fixtures/desk-balance-sync-fixture";

test("concurrent Day and Everything polls keep a healthy Studio project and its open task", async () => {
  const stack = await balanceSyncFixture();
  stack.runtime.now = () => SYNC_NOW;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    routes: {
      "/api/desk": () => handleGetDesk(stack.db, stack.runtime, undefined),
      "/api/desk/my-day": stack.readRoute,
      "/api/desk/studio": () => handleGetDeskStudio(stack.runtime),
    },
  });
  const read = async <T>(route: string) => {
    const result = await fetch(`http://127.0.0.1:${server.port}/api/desk${route}`);
    expect(result.status).toBe(200);
    return await result.json() as T;
  };
  const inspect = (day: MyDayView) => {
    expect(day.studioStatus).toBe("synced");
    expect(day.studioProjects).toMatchObject([{ slug: "sketch", state: "active" }]);
    expect(day.studioTasks).toHaveLength(1);
    expect(day.priority?.coverage).toBe("complete");
    expect(day.priority?.items.map(item => item.id)).toEqual(day.studioTasks.map(task => task.id));
    expect(day.items.map(row => row.task.title)).toEqual(["Respond to the note on Which sketch?"]);
    return day.studioTasks;
  };
  try {
    await stack.note();
    const links = inspect(await read<MyDayView>("/my-day"));
    for (let poll = 0; poll < 3; poll++) {
      const [desk, day, source] = await Promise.all([
        read<DeskView>(""), read<MyDayView>("/my-day"), read<{ studio: { active: unknown[] } }>("/studio"),
      ]);
      expect(source.studio.active).toHaveLength(1);
      expect(inspect(day)).toEqual(links);
      if (!desk.myDay) throw new Error("Desk did not return My Day");
      expect(inspect(desk.myDay)).toEqual(links);
    }
    const release = await acquireStudioLock(stack.directory);
    if (!release) throw new Error("Reader left a Studio lock");
    try {
      const held = await read<MyDayView>("/my-day");
      expect(held.studioStatus).toBe("unavailable");
      expect(held.priority?.coverage).toBe("partial");
      expect(held.priority?.items).toEqual([]);
      await expect(syncStudioBalance(stack.db, stack.runtime.options, Date.now(), true)).rejects.toThrow("busy or unavailable");
      expect(await acquireStudioLock(stack.directory)).toBeNull();
    } finally { await release(); }
    expect(inspect(await read<MyDayView>("/my-day"))).toEqual(links);
  } finally {
    await server.stop(true);
    await stack.close();
  }
});
