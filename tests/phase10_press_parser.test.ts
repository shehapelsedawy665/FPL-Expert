import { describe, expect, it } from "vitest";
import { parsePressConferenceNotesOffline } from "../services/availability_intelligence";

const squad = [
  { id: 12, web_name: "Saka", team: 1 },
  { id: 20, web_name: "Haaland", team: 11 },
];

function statusFor(text: string, name = "Saka") {
  const signals = parsePressConferenceNotesOffline(text, squad);
  const signal = signals.find((item) => item.player_name === name);
  return signal ? signal.injury_status : null;
}

describe("offline press-conference parser", () => {
  it("reads a negated availability sentence as ruled out", () => {
    expect(
      statusFor(
        "Saka felt something in his hamstring. He has not trained and will not be available this weekend."
      )
    ).toBe("RULED_OUT");
  });

  it("reads wont play as ruled out", () => {
    expect(statusFor("Saka won't play on Saturday.")).toBe("RULED_OUT");
  });

  it("reads not fit as ruled out", () => {
    expect(statusFor("Saka is not fit for the weekend.")).toBe("RULED_OUT");
  });

  it("treats a missed training week as high doubt, not good news", () => {
    expect(statusFor("Saka hasn't trained all week.")).toBe("HIGH_DOUBT");
  });

  it("still reads a plainly positive sentence as available", () => {
    expect(statusFor("Saka has trained all week and is available.")).toBe("AVAILABLE");
  });

  it("still reads a doubtful sentence as doubt", () => {
    expect(statusFor("Saka is a major doubt for the weekend.")).toBe("HIGH_DOUBT");
  });
});
