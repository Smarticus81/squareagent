import { describe, it, expect } from "vitest";
import { v1 } from "@workspace/api-zod";

describe("assistant connection editing", () => {
  it("keeps existing assignments when only the name changes", () => {
    expect(v1.UpdateAgentProfileRequest.parse({ displayName: "June" })).toEqual({ displayName: "June" });
  });
  it("can explicitly return to the workspace default", () => {
    const cleared = { venueId: null, connectedServiceId: null };
    expect(v1.UpdateAgentProfileRequest.parse(cleared)).toEqual(cleared);
  });
  it("still requires positive integer venue IDs", () => {
    for (const venueId of [-1, 0, .5, "12"]) {
      expect(v1.UpdateAgentProfileRequest.safeParse({ venueId }).success).toBe(false);
    }
  });
});
