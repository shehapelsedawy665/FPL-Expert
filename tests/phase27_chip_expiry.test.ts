import { describe, expect, it } from "vitest";
import {
  CHIP_FIRST_HALF_END,
  CHIP_SECOND_HALF_START,
  deriveChipAvailability,
  evaluateChips,
} from "../services/chip_engine";

const chipOf = (chips: ReturnType<typeof deriveChipAvailability>, name: string) =>
  chips.find((chip) => chip.chip === name)!;

describe("chip copies and their expiry", () => {
  it("states the half boundary the official API uses", () => {
    expect(CHIP_FIRST_HALF_END).toBe(19);
    expect(CHIP_SECOND_HALF_START).toBe(20);
  });

  it("marks every first-half copy as expiring at the GW19 deadline", () => {
    const chips = deriveChipAvailability(null, 18);
    for (const chip of chips) {
      expect(chip.available).toBe(true);
      expect(chip.expires_after_gameweek).toBe(19);
      expect(chip.expiry_note).toContain("GW19 deadline");
    }
  });

  it("loses an unused first-half Free Hit when the second half starts", () => {
    const firstHalf = deriveChipAvailability(null, 19);
    expect(chipOf(firstHalf, "FREE_HIT").expires_after_gameweek).toBe(19);

    const secondHalf = deriveChipAvailability(null, 20);
    expect(chipOf(secondHalf, "FREE_HIT").available).toBe(true);
    expect(chipOf(secondHalf, "FREE_HIT").expires_after_gameweek).toBeNull();
    expect(chipOf(secondHalf, "FREE_HIT").unlocks_at_gameweek).toBe(20);
  });

  it("does not let a first-half use block the second-half copy", () => {
    const history = { chips: [{ name: "freehit", event: 12 }] };
    expect(chipOf(deriveChipAvailability(history, 18), "FREE_HIT").available).toBe(false);
    expect(chipOf(deriveChipAvailability(history, 20), "FREE_HIT").available).toBe(true);
  });

  it("keeps a chip played in the last first-half gameweek from eating the second-half copy", () => {
    const history = { chips: [{ name: "freehit", event: 19 }] };
    expect(chipOf(deriveChipAvailability(history, 19), "FREE_HIT").available).toBe(false);
    expect(chipOf(deriveChipAvailability(history, 20), "FREE_HIT").available).toBe(true);
  });

  it("treats a chip used in the second half as unavailable there", () => {
    const history = { chips: [{ name: "bboost", event: 22 }] };
    expect(chipOf(deriveChipAvailability(history, 23), "BENCH_BOOST").available).toBe(false);
  });

  it("carries the expiry into the recommendation and says it in the reason", () => {
    const availability = deriveChipAvailability(null, 18);
    const recommendations = evaluateChips({
      gameweek: 18,
      availability,
      current_xi_points: 52.65,
      bench_points: 9.51,
      captain_points: 6.46,
      best_xi_points: 58.92,
      best_squad_points: 57.61,
    });
    const benchBoost = recommendations.find((chip) => chip.chip === "BENCH_BOOST")!;
    expect(benchBoost.expires_after_gameweek).toBe(19);
    expect(benchBoost.reason).toContain("GW19 deadline");

    const tripleCaptain = recommendations.find((chip) => chip.chip === "TRIPLE_CAPTAIN")!;
    expect(tripleCaptain.expires_after_gameweek).toBe(19);
  });

  it("does not claim an expiry on a chip that has already been used", () => {
    const availability = deriveChipAvailability({ chips: [{ name: "bboost", event: 9 }] }, 18);
    const recommendations = evaluateChips({
      gameweek: 18,
      availability,
      current_xi_points: 50,
      bench_points: 9,
      captain_points: 6,
      best_xi_points: 55,
      best_squad_points: 54,
    });
    const benchBoost = recommendations.find((chip) => chip.chip === "BENCH_BOOST")!;
    expect(benchBoost.available).toBe(false);
    expect(benchBoost.expires_after_gameweek).toBeNull();
  });
});
