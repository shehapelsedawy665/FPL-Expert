import { describe, expect, it } from "vitest";
import { isRtl, localizeDigits, normalizeLang, translate } from "../services/i18n";

describe("normalizeLang", () => {
  it("accepts arabic and defaults everything else to english", () => {
    expect(normalizeLang("ar")).toBe("ar");
    expect(normalizeLang("AR")).toBe("ar");
    expect(normalizeLang("en")).toBe("en");
    expect(normalizeLang(undefined)).toBe("en");
    expect(normalizeLang("fr")).toBe("en");
  });
});

describe("translate", () => {
  it("returns arabic for a known key", () => {
    expect(translate("ar", "nav.leagues", "Leagues")).toBe("الدوريات");
  });

  it("falls back to the english text when a key is missing", () => {
    expect(translate("ar", "does.not.exist", "Something")).toBe("Something");
  });

  it("returns english when the language is english", () => {
    expect(translate("en", "nav.leagues", "Leagues")).toBe("Leagues");
  });

  it("falls back to the key itself when there is no text at all", () => {
    expect(translate("ar", "does.not.exist")).toBe("does.not.exist");
  });
});

describe("direction", () => {
  it("marks arabic as right to left", () => {
    expect(isRtl("ar")).toBe(true);
    expect(isRtl("en")).toBe(false);
  });
});

describe("localizeDigits", () => {
  it("converts digits for arabic only", () => {
    expect(localizeDigits("644 points", "ar")).toBe("٦٤٤ points");
    expect(localizeDigits("644 points", "en")).toBe("644 points");
  });
});
