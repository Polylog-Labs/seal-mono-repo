import { expect, it } from "vitest";
import { marketClient } from "./market.js";

const answering = (status: number, body: string) =>
  marketClient({
    url: "https://relayer.example.test",
    fetch: async () => new Response(body, { status }),
  });

it("names the status when a failed answer carries no reason", async () => {
  for (const body of ["", "{}", "not json"])
    await expect(answering(404, body).rfqMakers()).rejects.toThrow(
      "Relayer: 404",
    );
});

it("joins the relayer's error and reason when it gives them", async () => {
  await expect(
    answering(
      409,
      JSON.stringify({ error: "quote_expired", reason: "past deadline" }),
    ).rfqMakers(),
  ).rejects.toThrow("quote_expired: past deadline");
});
