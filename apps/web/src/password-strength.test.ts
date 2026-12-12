import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MIN_DEVICE_PASSWORD_BITS,
  PASSPHRASE_WORDS,
  passwordStrength,
  suggestPassphrase,
} from "./password-strength";
import {
  heldKeyIsWeaker,
  noteDevicePassword,
  weakDevicePassword,
} from "./weak-device-password";
import { newKdf, KDF_LIMITS, type AccountKdf } from "./account-file";

/** The device key this page holds: set by an unlock, dropped by Lock. */
let held: { kdf: AccountKdf; key: CryptoKey } | null = null;
vi.mock("./account-session", () => ({ heldDeviceKey: () => held }));

describe("device password strength (issue #336)", () => {
  it("refuses an 8-character dictionary password, which length alone accepted", () => {
    // Before #336 the only rule was 8 characters, so "password" was a valid device password.
    expect([..."password"].length).toBeGreaterThanOrEqual(8);
    expect(passwordStrength("password")).toMatchObject({
      strong: false,
      warning: "common",
    });
  });

  it.each([
    "password",
    "Password1!",
    "P@ssw0rd2024",
    "p4ssw0rd",
    "iloveyou2024!",
    "Summer2024!",
    "mypassword123",
    "Hunter22",
    "letmeinplease",
    "12345678",
    "qwertyuiop",
    "1qaz2wsx3edc",
    "abcdefghijklmnop",
    "aaaaaaaaaaaa",
    "abcabcabcabc",
    "seal seal seal seal",
    "Tr0ub4dor&3",
    "elephant2024",
    "device pw 1234",
    "january february march april",
    "ilovemydogverymuch",
    "the cat sat on the mat",
    // Keyboard rows, shifted symbols and columns.
    "!@#$%^&*()_+",
    "1qaz2wsx3edc4rfv5tgb",
    "йцукенгшщзхъфывапролджэ",
    "ㅂㅈㄷㄱㅅㅛㅕㅑㅐㅔ",
    // Alphabets and numerals in order, and everyday words in scripts it can't read.
    "あいうえおかきくけこ",
    "一二三四五六七八九十",
    "안녕하세요반갑습니다",
    "あいうえお かきくけこ さしすせそ たちつてと なにぬねの",
    "猫 猫 猫 猫 猫 猫",
    // Names, pop culture, pets and phone numbers.
    "pikachu2024!",
    "davidbeckham23",
    "johnsmith1985",
    "MyCatIsFluffy!",
    "+1 (415) 555-2671",
    "4155552671",
    // Digits of other scripts are the same digits.
    "０９０５８３９２７１４",
    "٠٥٨٣٩٢٧١٤٦",
    // Short, common words of other scripts, and runs read through the spaces.
    "我 你 他 的 是",
    "的 一 是 不 了",
    "我 爱 你 中 国",
    "一 二 三 四 五",
    "人 大 小 上 下 天",
    "あい うえ おか きく けこ",
    "αβ γδ εζ ηθ ικ",
    "он мы вы их её",
    "да не он на по",
    "дом кот лес сон мир",
    // Words and a year.
    "myjobsucks2024",
    // Names, brands and words with dates or years: digits cost what digits cost.
    "Anna15.03.1985",
    "Absorb07.07.1966",
    "Acquire18061977",
    "Jessica12/12/1992",
    "Emma2010-05-05",
    "Netflix2024!",
    "Coinbase2024!",
    "Volkswagen2024!",
    "Kowalski1980!",
    "Max.Mustermann.1980",
    "Acquire2024!",
    "passworD!",
    // Backwards.
    "drowssaP!",
    "4202drowssaP",
    "nodnabA2024!",
    // Keyboard and alphabet walks, interleaved, doubled or in blocks.
    "1q2w3e4r5t6y",
    "q1w2e3r4t5y6",
    "1qa2ws3ed4rf",
    "a1b2c3d4e5f6",
    "1q2w3e4r5t6y7u8i9o0p",
    "112233445566778899",
    "aabbccddeeff",
    "123qweasdzxc!@#",
    "qweasdzxcrtyfghvbn",
    // The number rows of AZERTY and QWERTZ.
    "&é\"'(-è_çà)=",
    '!"§$%&/()=?',
    // Spelled out, and email addresses.
    "p.a.s.s.w.o.r.d",
    "p-a-s-s-w-o-r-d",
    "john.doe@gmail.com",
    "michael.johnson@yahoo.com",
  ])("refuses %j", (password) => {
    expect(passwordStrength(password).strong).toBe(false);
  });

  it.each([
    "correct horse battery staple",
    "purple monkey dishwasher lamp",
    "fixture passphrase with seven plain words",
    // Safari's suggested passwords and password-manager output.
    "bexwod-3vYzga-qikgyf",
    "vK8#qZ2!mW9$xR4p",
    "Xk9vR2mQ7tLp4wZs8nBc",
    "?^V@u+MBW!5c",
    "TBFeCsUOkODkec",
    "a83957201846c2f1",
    // A short run like xyz inside random letters doesn't make them guessable.
    "tqbxyzwkmrpl",
    // Passphrases in other scripts, with spaces or, as Chinese and Japanese are written, without.
    "тюленчик плавает в море ночью",
    "我们今天晚上一起去看电影然后吃火锅",
    "магазинтеатрвремявопроскрасота",
    "오늘은날씨가정말좋아서산책을하러갑니다",
    "きょうはいいてんきですねさんぽにいきましょう",
  ])("accepts %j", (password) => {
    const strength = passwordStrength(password);
    expect(strength.strong).toBe(true);
    expect(strength.bits).toBeGreaterThanOrEqual(MIN_DEVICE_PASSWORD_BITS);
    expect(strength.warning).toBeUndefined();
  });

  it("names why a password is weak", () => {
    expect(passwordStrength("qwertyuiop").warning).toBe("pattern");
    expect(passwordStrength("Summer2024!").warning).toBe("common");
    expect(passwordStrength("zqxvkw").warning).toBeUndefined();
    expect(passwordStrength("!@#$%^&*()_+").warning).toBe("pattern");
    expect(passwordStrength("").bits).toBe(0);
  });

  it("accepts random password-manager output: at most 1% refused", () => {
    // mulberry32: the same draws on every run.
    let seed = 336;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    const lower = "abcdefghijklmnopqrstuvwxyz";
    const alphanumeric = lower + lower.toUpperCase() + "0123456789";
    const full = alphanumeric + "!@#$%^&*()-_=+[]{};:,.<>/?~|";
    for (const [characters, length] of [
      [full, 12],
      ["0123456789abcdef", 16],
      [alphanumeric, 14],
      [alphanumeric, 16],
      [lower, 20],
    ] as const) {
      const draws = 1500;
      let refused = 0;
      for (let draw = 0; draw < draws; draw++) {
        let password = "";
        for (let index = 0; index < length; index++)
          password += characters[Math.floor(random() * characters.length)];
        if (!passwordStrength(password).strong) refused++;
      }
      expect(refused / draws, `${length} of ${characters}`).toBeLessThanOrEqual(
        0.01,
      );
    }
  }, 60_000);

  it("counts words of other scripts between spaces: five or six pass, three don't", () => {
    // A few dozen everyday words per script, as a person would pick them.
    const words = {
      zh: "时间 朋友 学校 天气 电脑 音乐 苹果 太阳 月亮 星星 老师 学生 医生 城市 国家 世界 公司 工作 生活 家庭 孩子 妈妈 爸爸 中国 北京 上海 东西 问题 地方 早上 晚上 今天 明天 银行 汽车 飞机 火车 咖啡 米饭 面条",
      ja: "さくら ねこ いぬ そら うみ やま かわ はな ほし つき たいよう ともだち がっこう せんせい でんしゃ くるま ひこうき りんご みかん ごはん おちゃ さかな とり くも あめ ゆき かぜ まど いえ へや ほん かばん くつ ぼうし てがみ しごと まち みち こども",
      ko: "사랑 친구 학교 하늘 바다 나무 커피 음악 사과 고양이 강아지 선생님 학생 의사 도시 나라 세계 회사 가족 아이 엄마 아빠 한국 서울 부산 문제 아침 저녁 오늘 내일 은행 자동차 비행기 기차 우유 밥 옷 산 강 별",
      ru: "дом кот собака солнце небо море река лес город друг мама папа школа работа книга окно дверь стол стул вода хлеб молоко чай кофе машина поезд самолёт улица ночь утро вечер зима весна лето осень снег дождь ветер звезда",
    };
    let seed = 372;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    /** `count` different words, drawn at random. */
    const phrase = (list: string[], count: number) => {
      const left = [...list];
      return Array.from(
        { length: count },
        () => left.splice(Math.floor(random() * left.length), 1)[0],
      ).join(" ");
    };
    // Words a passphrase needs: more where everyday words are a syllable or two (ねこ, 밥).
    const needed = { zh: 5, ja: 6, ko: 6, ru: 5 };
    for (const [script, text] of Object.entries(words)) {
      const list = text.split(" ");
      const count = needed[script as keyof typeof needed];
      const draws = 300;
      let passed = 0;
      for (let draw = 0; draw < draws; draw++) {
        if (passwordStrength(phrase(list, count)).strong) passed++;
        expect(passwordStrength(phrase(list, 3)).strong, script).toBe(false);
        expect(passwordStrength(phrase(list, 2)).strong, script).toBe(false);
      }
      expect(passed / draws, script).toBeGreaterThanOrEqual(0.95);
    }
  }, 60_000);

  it("rates the password as it is used: normalized", () => {
    expect(passwordStrength("  correct   horse battery staple ")).toEqual(
      passwordStrength("correct horse battery staple"),
    );
  });

  it("ignores invisible characters and combining marks", () => {
    expect(passwordStrength("pa\u200bss\u00adwo\u0301rd").bits).toBe(
      passwordStrength("password").bits,
    );
  });

  it("judges long input by its start, quickly", () => {
    expect(passwordStrength("０".repeat(1_000_000))).toEqual(
      passwordStrength("0".repeat(128)),
    );
  });

  it("suggests passphrases of random words the check accepts", () => {
    const seen = new Set<string>();
    for (let index = 0; index < 200; index++) {
      const phrase = suggestPassphrase();
      expect(phrase.split(" ")).toHaveLength(PASSPHRASE_WORDS);
      expect(passwordStrength(phrase).strong).toBe(true);
      seen.add(phrase);
    }
    expect(seen.size).toBe(200);
  });
});

describe("a weak device password from before the check", () => {
  afterEach(() => {
    held = null;
  });
  const kdf = () =>
    newKdf({
      memoryKiB: KDF_LIMITS.minMemoryKiB,
      passes: KDF_LIMITS.minPasses,
    });

  it("is flagged while its key is held", () => {
    const weak = kdf();
    noteDevicePassword("device pw 1234", weak);
    expect(weakDevicePassword()).toBe(false);
    held = { kdf: weak, key: {} as CryptoKey };
    expect(weakDevicePassword()).toBe(true);
    // Locked: nothing held, nothing to prompt.
    held = null;
    expect(weakDevicePassword()).toBe(false);
  });

  it("is no longer flagged once the password changes", () => {
    const weak = kdf();
    held = { kdf: weak, key: {} as CryptoKey };
    noteDevicePassword("password", weak);
    expect(weakDevicePassword()).toBe(true);
    const next = kdf();
    held = { kdf: next, key: {} as CryptoKey };
    noteDevicePassword("correct horse battery staple", next);
    expect(weakDevicePassword()).toBe(false);
  });

  it("is never flagged for a strong one", () => {
    const strong = kdf();
    held = { kdf: strong, key: {} as CryptoKey };
    noteDevicePassword("purple monkey dishwasher lamp", strong);
    expect(weakDevicePassword()).toBe(false);
  });

  it("keeps an account's strong password rather than move it under a weak held key", () => {
    const weak = kdf();
    held = { kdf: weak, key: {} as CryptoKey };
    noteDevicePassword("device pw 1234", weak);
    expect(heldKeyIsWeaker("purple monkey dishwasher lamp")).toBe(true);
    expect(heldKeyIsWeaker("hunter22")).toBe(false);
    // A held key not known to be weak is shared as before.
    held = { kdf: kdf(), key: {} as CryptoKey };
    expect(heldKeyIsWeaker("purple monkey dishwasher lamp")).toBe(false);
  });
});
