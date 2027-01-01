import { expect, test } from "vitest";
import { measuredAs } from "./measured-as";
import { sha } from "./test-builds";
import { ciProject, run } from "./test-ci";
import { white } from "./test-masked";

test("a result stands for a pick with the same image only when the ignore areas are the same", async () => {
  const at = await ciProject();
  const { row } = await run(at, at.acme.token, { branch: "main", commit: sha(1), png: white });
  const sent = { results: [{ baselineId: row.id }] };
  const pick = { id: "pick", imageKey: row.imageKey, ignore: row.ignore };
  const area = { x: 0, y: 0, width: 4, height: 4 };
  expect(await measuredAs(at.db, sent, pick)).toBe(row.id);
  expect(await measuredAs(at.db, sent, { ...pick, ignore: [area] })).toBe("pick");
  expect(await measuredAs(at.db, sent, { ...pick, imageKey: "another" })).toBe("pick");
});
