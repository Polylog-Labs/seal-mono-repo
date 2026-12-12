import { afterEach, describe, expect, it } from "vitest";
import {
  activate,
  en,
  fill,
  onLocale,
  placeholders,
  plural,
  pluralKey,
  say,
  t,
} from "../../shared/i18n/core";

afterEach(() => activate("en"));

describe("translation", () => {
  it("shows English until a translation exists", () => {
    activate("ru", {});
    expect(t("Swap {amount}", { amount: "1.5 ETH" })).toBe("Swap 1.5 ETH");
  });
  it("never shows a translation of an earlier English text", () => {
    activate("ru", { "Shield tokens": "Шилдить токены" });
    expect(t("Shield your tokens")).toBe("Shield your tokens");
  });
  it("fills placeholders, leaving unknown ones and inherited names alone", () => {
    expect(fill("{a} {b} {toString}", { a: 1 })).toBe("1 {b} {toString}");
    expect(placeholders("{b} {a} {b}")).toEqual(["a", "b"]);
  });
  it("keeps two meanings of one word apart", () => {
    activate("ru", { Close: "Закрыть", "position|Close": "Закрыть позицию" });
    expect(t("Close")).toBe("Закрыть");
    expect(t("Close", undefined, "position")).toBe("Закрыть позицию");
  });
  it("uses each language's plural forms", () => {
    activate("ru", {
      [pluralKey("# note", "# notes")]: {
        one: "# нота",
        few: "# ноты",
        many: "# нот",
        other: "# ноты",
      },
    });
    expect([1, 2, 5, 21].map((n) => plural(n, "# note", "# notes"))).toEqual([
      "1 нота",
      "2 ноты",
      "5 нот",
      "21 нота",
    ]);
    expect(plural(1000, "# block", "# blocks")).toBe("1,000 blocks");
  });
  it("shows English when a translation loses or adds a value", () => {
    activate("ru", {
      "Send {amount}": "Отправить",
      Receive: "Получить {amount}",
    });
    expect(t("Send {amount}", { amount: "5 USDC" })).toBe("Send 5 USDC");
    expect(t("Receive")).toBe("Receive");
  });
  it("ignores catalog keys that come from the prototype", () => {
    activate("ru", {});
    expect(t("constructor")).toBe("constructor");
  });
  it("keeps English inside the code and translates it where it is shown", () => {
    const chain = "Base";
    const error = new Error(
      en`Wrong network: this relayer doesn’t serve ${chain}.`,
    );
    activate("ru", {
      "Wrong network: this relayer doesn’t serve {0}.":
        "Не та сеть: релейер не работает с {0}.",
      Withdraw: "Вывести",
    });
    expect(error.message).toBe(
      "Wrong network: this relayer doesn’t serve Base.",
    );
    expect(say(error.message)).toBe("Не та сеть: релейер не работает с Base.");
    expect(say(en("Withdraw"))).toBe("Вывести");
    expect(say("execution reverted: 0x1234")).toBe(
      "execution reverted: 0x1234",
    );
    activate("en");
    expect(say(error.message)).toBe(error.message);
  });
  it("matches the most specific text and keeps its values exact", () => {
    activate("ru", {
      "Send {0}": "Отправить {0}",
      "Send {0} to {1} again": "Отправить {1} ещё раз: {0}",
      "{0} of {1}": "{0} из {1}",
    });
    expect(say("Send 1,234.56 USDC to $& again")).toBe(
      "Отправить $& ещё раз: 1,234.56 USDC",
    );
    // Four letters of its own are too few to recognise a sentence by.
    expect(say("3 of 5")).toBe("3 of 5");
    expect(say("Send 5 USDC")).toBe("Send 5 USDC");
  });
  it("shows kept English in its context, else as it stands alone", () => {
    activate("ru", {
      Deposit: "Внести",
      "noun|Deposit": "Депозит",
      Close: "Закрыть",
    });
    expect(en("Deposit", "noun")).toBe("Deposit");
    expect(say("Deposit", "noun")).toBe("Депозит");
    expect(say("Deposit")).toBe("Внести");
    expect(say("Close", "noun")).toBe("Закрыть");
  });

  it("translates a count inside a sentence", () => {
    activate("ru", {
      "Spent {0} (on chain).": "Потрачено: {0} (ончейн).",
      "# note || # notes": {
        one: "# нота",
        few: "# ноты",
        many: "# нот",
        other: "# ноты",
      },
    });
    expect(say("Spent 1 note (on chain).")).toBe("Потрачено: 1 нота (ончейн).");
    expect(say("Spent 3 notes (on chain).")).toBe(
      "Потрачено: 3 ноты (ончейн).",
    );
    expect(say("Spent 3 coins (on chain).")).toBe(
      "Потрачено: 3 coins (ончейн).",
    );
  });

  it("tells listeners about a change until they leave", () => {
    let calls = 0;
    const leave = onLocale(() => calls++);
    activate("ru");
    leave();
    activate("en");
    expect(calls).toBe(1);
  });
});
