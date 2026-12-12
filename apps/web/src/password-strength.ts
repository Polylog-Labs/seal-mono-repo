import { LangEn } from "ethers";
import { normalizePassword } from "./account-argon2";

/**
 * How hard a device password is to guess, in bits: roughly log2 of the guesses an attacker who
 * knows how people choose passwords needs. The device password is the only thing between a copy
 * of this browser's data and the 24 recovery words it protects, and each guess can be checked
 * offline (issue #336), so a new one needs `MIN_DEVICE_PASSWORD_BITS`.
 *
 * Self-contained and dictionary-light, after zxcvbn: the estimate is the cheapest way through the
 * password, character by character, where common passwords, words and names (look-alikes and
 * backwards too), keyboard rows and columns (also interleaved, doubled or in blocks), alphabets
 * in order, repeats, dates, years and phone numbers each count as the few guesses they are.
 * Everything else counts as random over its own character class, plus `CLASS_CHANGE_BITS` at
 * each change of class (where a password manager's mix of classes gets its strength). Only
 * letters whose pairs read like English get less, 3 bits each, and scripts it can't read get a
 * conservative few bits a character, or, for a word between spaces, the bits of a word that long.
 */
export const MIN_DEVICE_PASSWORD_BITS = 50;

export type PasswordWarning = "common" | "pattern";
export interface PasswordStrength {
  bits: number;
  strong: boolean;
  /** Why it is weak, when one guessable part explains it. */
  warning?: PasswordWarning;
}

/**
 * The most common passwords and the words they are built from, most common first. Matched in
 * lowercase, with look-alike digits and symbols read as letters (p4ssw0rd).
 */
const COMMON_WORDS = (
  "password passwd qwerty letmein iloveyou welcome monkey dragon master shadow sunshine " +
  "princess football baseball superman batman trustno login admin secret hello freedom " +
  "whatever michael jordan charlie hunter killer jennifer jessica ashley thomas daniel andrew " +
  "joshua matthew robert pepper ginger buster tigger cookie summer winter spring autumn flower " +
  "orange banana cheese chocolate computer internet google samsung apple starwars pokemon " +
  "naruto mustang ferrari matrix maggie lovely angel baby babygirl family forever friend " +
  "friends happy heaven jesus christ blessed purple yellow silver golden diamond lucky daddy " +
  "mommy mother father sister brother london paris berlin moscow america canada mexico china " +
  "japan korea india russia soccer hockey guitar music money crypto bitcoin ethereum wallet " +
  "private privacy device phone mobile test testing guest user default changeme pass love " +
  "seal pool secure security account unlock open sesame access qazwsx asdf zxcv abcd " +
  "hallo hola bonjour ciao privet marina natasha qwertz azerty nothing world january " +
  "february march april june july august september october november december monday " +
  "tuesday wednesday thursday friday saturday sunday job sucks hate"
).split(" ");
/** Whole passwords that are guessed first and aren't words. */
const COMMON_WHOLE = (
  "123456 12345678 123456789 1234567890 1q2w3e4r 1qaz2wsx qazwsx zaq12wsx 123qwe qwe123 " +
  "000000 111111 123123 654321 666666 121212 7777777 112233 abc123 a1b2c3 1234qwer q1w2e3r4 " +
  "qwerty123 password1 passw0rd iloveyou1"
).split(" ");
/** Everyday English words, roughly most frequent first: sentences are guessed too. */
const ENGLISH = (
  "the and you that was for are with his they this have from one had word but not what all " +
  "my me we us it is to in of go no so up do be he hi am an at by or on if as " +
  "were when your can said there use each which she how their will other about out many then " +
  "them these some her would make like him into time has look two more write see number way " +
  "could people than first water been call who its now find long down day did get come made " +
  "may part over new sound take only little work know place year live back give most very " +
  "after thing our just name good man think say great where help through much before line " +
  "right too mean old any same tell boy follow came want show also around form three small " +
  "set put end does another well large must big even such because turn here why ask went men " +
  "read need land home move try kind hand again change off play air away animal house point " +
  "page letter answer found study still learn should high every near add food between own " +
  "below country plant last school keep tree never start city earth eye light thought head " +
  "under story saw left few while along might close something seem next hard example begin " +
  "life always those both paper together got group often run important until children side " +
  "feet car night walk white sea began grow took river four carry state once book hear stop " +
  "without second later miss idea enough eat face watch far really almost let above girl boy " +
  "sometimes mountain cut young talk soon list song being leave dog cat kitty puppy sweet " +
  "dear honey sexy cute pretty star sun moon fire ice king queen prince god"
).split(" ");
/**
 * Names people put in passwords, most common first in each list: first names, surnames (both
 * after the US census and SSA lists, plus a few common elsewhere), pop culture, and pets.
 */
const FIRST_NAMES = (
  "james john robert michael william david richard joseph thomas charles christopher daniel " +
  "matthew anthony mark donald steven paul andrew joshua kenneth kevin brian george timothy " +
  "ronald edward jason jeffrey ryan jacob gary nicholas eric jonathan stephen larry justin " +
  "scott brandon benjamin samuel gregory alexander frank patrick raymond jack dennis jerry " +
  "tyler aaron jose adam nathan henry douglas zachary peter kyle noah ethan jeremy walter " +
  "christian keith roger terry austin sean gerald carl harold dylan arthur lawrence jordan " +
  "jesse bryan billy bruce gabriel joe logan alan juan albert willie elijah wayne randy " +
  "vincent mason roy ralph bobby russell bradley philip eugene mary patricia jennifer linda " +
  "elizabeth barbara susan jessica sarah karen lisa nancy betty sandra margaret ashley " +
  "kimberly emily donna michelle carol amanda melissa deborah stephanie dorothy rebecca " +
  "sharon laura cynthia amy kathleen angela shirley brenda emma anna pamela nicole samantha " +
  "katherine christine helen debra rachel carolyn janet maria catherine heather diane olivia " +
  "julie joyce victoria ruth virginia lauren kelly christina joan evelyn judith andrea hannah " +
  "megan cheryl jacqueline martha madison teresa gloria sara janice ann kathryn abigail sophia " +
  "frances jean alice judy isabella julia grace amber denise danielle marilyn beverly " +
  "charlotte natalie theresa diana brittany doris kayla alexis lori marie alex max sam ben " +
  "tom nick mike chris matt dan steve tony jim bob bill dave kate ivan dmitry sergey alexey " +
  "andrey olga elena tatiana irina svetlana natalia anastasia yuki hiroshi wei ming jun min " +
  "carlos luis miguel javier ahmed mohamed ali fatima mehmet ayse"
).split(" ");
const SURNAMES = (
  "smith johnson williams brown jones garcia miller davis rodriguez martinez hernandez lopez " +
  "gonzalez wilson anderson thomas taylor moore jackson martin lee perez thompson white " +
  "harris sanchez clark ramirez lewis robinson walker young allen king wright scott torres " +
  "nguyen hill flores green adams nelson baker hall rivera campbell mitchell carter roberts " +
  "gomez phillips evans turner diaz parker cruz edwards collins reyes stewart morris morales " +
  "murphy cook rogers gutierrez ortiz morgan cooper peterson bailey reed kelly howard ramos " +
  "kim cox ward richardson watson brooks chavez wood james bennett gray mendoza ruiz hughes " +
  "price alvarez castillo sanders patel myers long ross foster jimenez ivanov petrov smirnov " +
  "wang zhang liu chen yang huang zhao zhou tanaka suzuki sato takahashi watanabe park choi " +
  "silva santos oliveira yilmaz kaya muller schmidt schneider fischer weber mustermann " +
  "musterfrau doe kowalski nowak dupont rossi"
).split(" ");
const POP_CULTURE = (
  "pikachu pokemon mario luigi zelda sonic naruto goku vegeta batman superman spiderman " +
  "ironman hulk thor loki yoda vader skywalker starwars harrypotter potter hermione gandalf " +
  "frodo hogwarts beckham messi ronaldo neymar jordan kobe lebron federer nadal beyonce " +
  "rihanna shakira eminem madonna elvis beatles metallica nirvana marvel disney mickey minnie " +
  "barbie hellokitty snoopy garfield scooby simpsons homer bart shrek elsa frozen minecraft " +
  "fortnite roblox tetris titanic avatar rocky rambo terminator jamesbond sherlock dexter " +
  "joker gotham chelsea arsenal liverpool barcelona madrid juventus yankees lakers satoshi " +
  "nakamoto vitalik buterin"
).split(" ");
const PETS = (
  "fluffy buddy bella lucy daisy molly bailey maggie sophie chloe luna coco rocky lola milo " +
  "oliver leo simba tiger shadow smokey oreo pepper ginger rex fido spot kitty mittens " +
  "whiskers snowball princess bear duke"
).split(" ");
/** Brands, apps and coins people name passwords after. */
const BRANDS = (
  "google apple microsoft amazon facebook instagram twitter netflix youtube spotify tiktok " +
  "snapchat whatsapp telegram discord github gitlab paypal dropbox linkedin reddit yahoo " +
  "gmail outlook hotmail samsung nokia sony nintendo playstation xbox steam iphone android " +
  "windows linux coinbase binance kraken metamask uniswap opensea dogecoin solana cardano " +
  "polygon chainlink tether ledger trezor bitcoin ethereum volkswagen mercedes porsche " +
  "toyota honda bmw audi ferrari lamborghini tesla ford chevrolet nissan mazda yamaha " +
  "kawasaki harley ducati nike adidas puma gucci chanel rolex cocacola pepsi starbucks " +
  "mcdonalds lego ikea"
).split(" ");
/** Mail domains, for passwords that are an email address. */
const MAIL_DOMAINS = (
  "gmail.com yahoo.com hotmail.com outlook.com icloud.com mail.ru yandex.ru aol.com " +
  "live.com msn.com gmx.de gmx.com web.de proton.me protonmail.com qq.com 163.com naver.com " +
  "yahoo.co.jp hotmail.co.uk yahoo.co.uk mail.com me.com"
).split(" ");
/** Bits to guess each listed word: log2 of its rank, plus bits for which list it is on. */
const COMMON = new Map<string, number>();
for (const [list, extra] of [
  [[...COMMON_WHOLE, ...COMMON_WORDS], 1],
  [ENGLISH, 2],
  [FIRST_NAMES, 3],
  [SURNAMES, 3],
  [POP_CULTURE, 3],
  [PETS, 3],
  [BRANDS, 3],
] as const)
  for (const [rank, word] of list.entries()) {
    const bits = Math.log2(rank + 2) + extra;
    if (!(COMMON.get(word)! <= bits)) COMMON.set(word, bits);
  }

/**
 * The commonest English letter pairs. A run of letters reads like a word when nearly all its
 * pairs are among them; about one pair in four of random letters is.
 */
const BIGRAMS = new Set(
  (
    "th he in er an re on at en nd ti es or te of ed is it al ar st to nt ng se ha as ou io " +
    "le ve co me de hi ri ro ic ne ea ra ce li ch ll be ma si om ur ca el ta la ns di fo ho " +
    "pe ec pr no ct us ac ot il tr ly nc et ut ss so rs un lo wa ge ie wh ee wi em ad ol rt " +
    "po we na ul ni ts mo ow pa im mi ai sh ir su id os iv ia am fi ci vi pl ig tu ev ld ry " +
    "mp fe bl ab gh ty op wo sa ay ex ke fr oo av ag if ap gr od bo sp rd do uc bu ei ov by " +
    "rm ep tt oc fa ef cu rn sc gi da yo cr cl du ga qu ue ff ba ey ls va um pp ua up lu go"
  ).split(" "),
);

/**
 * Runs people type without thinking: keyboard rows and columns (QWERTY, QWERTZ, AZERTY, their
 * shifted symbols, ЙЦУКЕН and the Korean two-set layout), and alphabets and numerals in order.
 */
const RUNS = [
  "`1234567890-=",
  "~!@#$%^&*()_+",
  "qwertyuiop[]\\",
  "asdfghjkl;'",
  "zxcvbnm,./",
  "qwertzuiopü",
  "1234567890ß",
  '°!"§$%&/()=?`',
  "&e\"'(-e_ca)=",
  "1234567890°+",
  "yxcvbnm",
  "azertyuiop",
  "qsdfghjklm",
  "wxcvbn",
  "1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik,9ol.0p;/",
  "zaq1xsw2cde3vfr4bgt5nhy6mju7,ki8.lo9/;p0",
  "qazwsxedcrfvtgbyhnujmikolp",
  "!qaz@wsx#edc$rfv%tgb^yhn&ujm*ik<(ol>)p:?",
  "йцукенгшщзхъ",
  "фывапролджэ",
  "ячсмитьбю",
  "ㅂㅈㄷㄱㅅㅛㅕㅑㅐㅔ",
  "ㅁㄴㅇㄹㅎㅗㅓㅏㅣ",
  "ㅋㅌㅊㅍㅠㅜㅡ",
  "ㅃㅉㄸㄲㅆ",
  "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん",
  "アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン",
  "〇一二三四五六七八九十百千万",
  "零壹贰叁肆伍陆柒捌玖拾",
  "абвгдеёжзийклмнопрстуфхцчшщъыьэюя",
  "αβγδεζηθικλμνξοπρστυφχψω",
];
const RUN_BITS = Math.log2(RUNS.length * 2 * 12);

/** Digits and symbols people type for look-alike letters. */
const LEET: Record<string, string> = {
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  "8": "b",
  "9": "g",
  "@": "a",
  $: "s",
  "!": "i",
  "|": "l",
  "+": "t",
};

type Class = "latin" | "digit" | "symbol" | "space" | "letter" | "other";
const LATIN = /^[a-z]$/;
/** Characters a passphrase uses between words. */
const SEPARATORS = new Set(["-", "_", ".", ",", "/", "+"]);

/** A letter as analysed: lowercase, and Latin accents dropped (é is e). */
function fold(char: string) {
  const lower = char.toLowerCase();
  if (!/\p{Script=Latin}/u.test(lower)) return lower;
  const base = lower.normalize("NFD").replace(/\p{M}/gu, "");
  return [...base].length === 1 ? base : lower;
}
function classOf(folded: string): Class {
  if (LATIN.test(folded)) return "latin";
  if (/^[0-9]$/.test(folded)) return "digit";
  if (/^\s$/u.test(folded)) return "space";
  if (/^[\x21-\x7e]$/.test(folded)) return "symbol";
  if (/^[\p{L}\p{M}]$/u.test(folded)) return "letter";
  return "other";
}
/**
 * Bits for a letter of a script this estimate can't read, in running text: kept low on purpose,
 * near what a language model needs per character, as such text is a phrase more often than not.
 */
function scriptBits(char: string) {
  if (/\p{Script=Han}/u.test(char)) return 5;
  if (/\p{Script=Hangul}/u.test(char)) return 4.5;
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(char)) return 3;
  return 2.5;
}

/** How many of a run's letter pairs are common in English, from 0 to 1. */
const bigramShare = (letters: string[]) => {
  if (letters.length < 3) return 0;
  let common = 0;
  for (let index = 1; index < letters.length; index++)
    if (BIGRAMS.has(letters[index - 1] + letters[index])) common++;
  return common / (letters.length - 1);
};
const readsLikeWord = (letters: string[]) => bigramShare(letters) >= 0.75;
/** Bits a letter costs: 3 in a run that reads like a word, else random over 26. */
const letterBits = (share: number) =>
  share >= 0.75 ? WORD_LETTER_BITS : Math.log2(26);

/**
 * Capitals as people use them: none, all, one starting each word (CamelCase), or the last letter
 * alone. Anything else is random capitalization, a bit per letter.
 */
function capitals(chars: string[]) {
  const upper = chars.map(
    (char) => char !== char.toLowerCase() && char === char.toUpperCase(),
  );
  const count = upper.filter(Boolean).length;
  if (!count) return { random: false, bits: 0 };
  if (count === chars.length)
    return { random: false, bits: chars.length > 1 ? 1 : 0 };
  // Only the last letter: passworD.
  if (count === 1 && upper[chars.length - 1] && chars.length > 2)
    return { random: false, bits: 2 };
  const regular = upper.every(
    (isUpper, index) =>
      !isUpper ||
      ((index === 0 || !upper[index - 1]) &&
        index + 1 < chars.length &&
        !upper[index + 1]),
  );
  return regular && count * 3 <= chars.length + 2
    ? { random: false, bits: count }
    : { random: true, bits: chars.length };
}

/** Every run, both ways. */
const RUN_LINES = RUNS.flatMap((run) => [run, [...run].reverse().join("")]);
/**
 * Whether `text`, two or more characters, runs along a keyboard row or column or an alphabet,
 * or (with `steps`) steps through code points by one or two.
 */
function runLike(text: string, steps = true) {
  const points = [...text].map((char) => char.codePointAt(0)!);
  if (points.length < 2) return false;
  if (RUN_LINES.some((line) => line.includes(text))) return true;
  if (!steps) return false;
  const step = points[1] - points[0];
  return (
    step !== 0 &&
    Math.abs(step) <= 2 &&
    points.every((point, index) => !index || point - points[index - 1] === step)
  );
}

/**
 * Dates people write: day, month and year in either order, with one separator or none, and
 * years of two or four digits. A day of the past century or so: log2(365 × 120) bits.
 */
const DATE_BITS = Math.log2(365 * 120);
const DATE_FORMATS = [
  /^(\d\d?)([./_ -])(\d\d?)\2((?:19|20)\d\d)/,
  /^(\d\d?)([./_ -])(\d\d?)\2(\d\d)/,
  /^((?:19|20)\d\d)([./_ -])(\d\d?)\2(\d\d?)/,
  /^(\d\d)()(\d\d)((?:19|20)\d\d)/,
  /^((?:19|20)\d\d)()(\d\d)(\d\d)/,
  /^(\d\d)()(\d\d)(\d\d)/,
];
/** Lengths of the dates `text` starts with. */
function dateLengths(text: string) {
  const lengths = new Set<number>();
  for (const format of DATE_FORMATS) {
    const match = format.exec(text);
    if (!match) continue;
    const [first, , second, third] = [1, 2, 3, 4].map((group) =>
      Number(match[group]),
    );
    const day = (value: number) => value >= 1 && value <= 31;
    const month = (value: number) => value >= 1 && value <= 12;
    const valid =
      match[1].length === 4
        ? month(second) && day(third)
        : (day(first) && month(second)) ||
          (month(first) && day(second)) ||
          (match[4].length === 2 && month(second) && day(third));
    if (valid) lengths.add(match[0].length);
  }
  return [...lengths];
}

type Kind = "common" | "pattern" | "other";
interface Edge {
  from: number;
  bits: number;
  kind: Kind | "plain";
}

/** The cheapest way to type `text`, in bits, and the guessable part that saves the most. */
function estimate(text: string): { bits: number; warning?: PasswordWarning } {
  const chars = [...text];
  const n = chars.length;
  if (!n) return { bits: 0 };
  const folded = chars.map(fold);
  const skeleton = folded.map((char) => LEET[char] ?? char);
  const classes = folded.map(classOf);
  const joined = (from: number, to: number, of = folded) =>
    of.slice(from, to).join("");

  // A whole password from the common list, look-alikes and spaces aside.
  for (const candidate of [
    folded.filter((char) => !/\s/u.test(char)).join(""),
    skeleton.filter((char) => !/\s/u.test(char)).join(""),
  ]) {
    const bits = COMMON.get(candidate);
    if (bits !== undefined) return { bits, warning: "common" };
  }
  // The same unit over and over: abcabc, seal seal seal.
  const repeated = /^(.+?)(?:\s*\1)+$/su.exec(text);
  if (repeated) {
    const unit = estimate(repeated[1]);
    const count = text.split(repeated[1]).length - 1;
    return { bits: unit.bits + Math.log2(count), warning: "pattern" };
  }
  // Other readings of the whole password, when one is cheaper than the parts below.
  const readings: { bits: number; warning?: PasswordWarning }[] = [];
  // Letters spaced out by one separator: p.a.s.s.w.o.r.d.
  if (
    n >= 5 &&
    n % 2 === 1 &&
    /^[\s\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]$/u.test(chars[1]) &&
    chars.every((char, index) => (index % 2 === 1) === (char === chars[1]))
  ) {
    const letters = estimate(
      chars.filter((_, index) => index % 2 === 0).join(""),
    );
    readings.push({ bits: letters.bits + 2, warning: letters.warning });
  }
  // An email address: its name as words and names, its domain from the common ones.
  const email = /^([^@\s]+)@([^@\s]+\.[^@\s]+)$/u.exec(text);
  if (email) {
    const rank = MAIL_DOMAINS.indexOf(email[2].toLowerCase());
    const local = estimate(email[1]);
    readings.push({
      bits:
        local.bits +
        1 +
        (rank < 0 ? estimate(email[2]).bits : Math.log2(rank + 2) + 1),
      warning: local.warning,
    });
  }
  const reading = (result: { bits: number; warning?: PasswordWarning }) =>
    readings.reduce(
      (cheapest, other) => (other.bits < cheapest.bits ? other : cheapest),
      result,
    );

  // What each character costs typed on its own.
  const plain = new Array<number>(n).fill(0);
  for (let start = 0; start < n; ) {
    let end = start + 1;
    while (end < n && classes[end] === classes[start]) end++;
    const kind = classes[start];
    if (kind === "latin") {
      // Letters read as a word when their pairs read like English, either way round
      // (drowssap, for a bit more); random capitals double each letter.
      const forward = folded.slice(start, end);
      const backward = [...forward].reverse();
      const caps = capitals(chars.slice(start, end));
      const back = capitals(chars.slice(start, end).reverse());
      const reversed =
        bigramShare(backward) >= 0.75 &&
        bigramShare(backward) > bigramShare(forward) &&
        !back.random;
      const each =
        caps.random && !reversed
          ? Math.log2(52)
          : letterBits(bigramShare(reversed ? backward : forward)) +
            (reversed ? 1 / (end - start) : 0);
      for (let index = start; index < end; index++) plain[index] = each;
      if (reversed && back.bits) plain[start] += back.bits;
      if (!caps.random && !reversed) {
        // A bit for each capital, one for all of them.
        let left = caps.bits;
        for (let index = start; index < end && left; index++)
          if (chars[index] !== folded[index]) {
            plain[index] += 1;
            left--;
          }
      }
    } else
      for (let index = start; index < end; index++)
        plain[index] =
          kind === "digit"
            ? Math.log2(10)
            : kind === "symbol"
              ? Math.log2(33)
              : kind === "space"
                ? 0
                : kind === "letter"
                  ? scriptBits(chars[index])
                  : 6;
    start = end;
  }
  // A separator between two words is a choice of a few; a change of character class costs a
  // little: which class comes next, and where.
  for (let index = 0; index < n; index++) {
    const between =
      classes[index] === "symbol" &&
      SEPARATORS.has(folded[index]) &&
      classes[index - 1] === "latin" &&
      classes[index + 1] === "latin";
    if (between) plain[index] = 1;
    else if (
      index > 0 &&
      classes[index] !== classes[index - 1] &&
      classes[index] !== "space" &&
      classes[index - 1] !== "space" &&
      !(classes[index - 1] === "symbol" && SEPARATORS.has(folded[index - 1]))
    )
      plain[index] += CLASS_CHANGE_BITS;
  }
  const plainBits = (from: number, to: number) =>
    plain.slice(from, to).reduce((sum, bits) => sum + bits, 0);
  const caseBits = (from: number, to: number, reversed = false) => {
    const letters = chars.slice(from, to).filter((char) => /\p{L}/u.test(char));
    if (reversed) letters.reverse();
    return letters.length ? capitals(letters).bits : 0;
  };
  const leetBits = (from: number, to: number) => {
    let subs = 0;
    for (let index = from; index < to; index++)
      if (skeleton[index] !== folded[index]) subs++;
    return Math.min(subs, 3);
  };
  const hasLetter = (from: number, to: number) =>
    classes.slice(from, to).some((kind) => kind === "latin");

  /** Guessable parts starting at `start`. */
  function parts(start: number): Edge[] {
    const found: { length: number; bits: number; kind: Kind }[] = [];
    // A common password or word, as typed (1q2w3e4r) or with look-alikes read as letters
    // (p4ssw0rd), and either of them backwards for a bit more (drowssap).
    for (let length = Math.min(16, n - start); length >= 2; length--) {
      const end = start + length;
      const written = joined(start, end);
      const read = joined(start, end, skeleton);
      for (const [text, reversed, asWritten] of [
        [written, false, true],
        [read, false, false],
        [[...written].reverse().join(""), true, true],
        [[...read].reverse().join(""), true, false],
      ] as const) {
        const word = COMMON.get(text);
        if (
          word === undefined ||
          (!asWritten && !hasLetter(start, end)) ||
          // Short words backwards are mostly chance: ym, dna.
          (reversed && length < 4)
        )
          continue;
        found.push({
          length,
          bits:
            word +
            (asWritten ? 0 : leetBits(start, end)) +
            caseBits(start, end, reversed) +
            (reversed ? 1 : 0),
          kind: "common",
        });
      }
    }
    // A word spelled with look-alikes: tr0ub4dor.
    if (start === 0 || !LATIN.test(skeleton[start - 1])) {
      let end = start;
      while (end < n && LATIN.test(skeleton[end])) end++;
      if (
        end - start >= 3 &&
        leetBits(start, end) > 0 &&
        hasLetter(start, end) &&
        readsLikeWord(skeleton.slice(start, end))
      )
        found.push({
          length: end - start,
          bits:
            WORD_LETTER_BITS * (end - start) +
            leetBits(start, end) +
            caseBits(start, end),
          kind: "other",
        });
    }
    // Runs and sequences read through spaces too: 一 二 三 四 五 is still counting. `along`
    // holds where each character of the run is, spaces skipped.
    const along = typed.slice(typed.indexOf(start));
    const through = (count: number) => along[count - 1] + 1;
    // Along a keyboard row or column, or an alphabet, either way.
    if (classes[start] !== "space")
      for (const run of RUNS)
        for (const line of [run, [...run].reverse().join("")]) {
          let length = 0;
          let text = "";
          while (
            length < along.length &&
            line.includes((text += folded[along[length]]))
          )
            length++;
          if (length >= 4)
            found.push({
              length: through(length) - start,
              bits: RUN_BITS + Math.log2(length),
              kind: "pattern",
            });
        }
    // Code points going up or down by a small step: abcd, 1357, あいうえ.
    const code = (count: number) => folded[along[count]].codePointAt(0)!;
    if (classes[start] !== "space" && along.length > 1) {
      const step = code(1) - code(0);
      if (step !== 0 && Math.abs(step) <= 2) {
        let length = 2;
        while (
          length < along.length &&
          code(length) - code(length - 1) === step
        )
          length++;
        const digits = classes[start] === "digit";
        if (length >= (digits ? 3 : 4))
          found.push({
            length: through(length) - start,
            bits: Math.log2(digits ? 10 : 26) + Math.log2(length) + 1,
            kind: "pattern",
          });
      }
    }
    // Two or three runs side by side, a character of each in turn: 1q2w3e4r, a1b2c3,
    // 1qa2ws3ed.
    for (const lanes of [2, 3]) {
      let rows = 0;
      while (
        start + (rows + 1) * lanes <= n &&
        Array.from({ length: lanes }, (_, lane) =>
          Array.from(
            { length: rows + 1 },
            (_, row) => folded[start + row * lanes + lane],
          ).join(""),
        ).every((lane) => lane.length < 2 || runLike(lane))
      )
        rows++;
      if (rows >= 3)
        found.push({
          length: rows * lanes,
          bits: lanes * RUN_BITS + Math.log2(rows),
          kind: "pattern",
        });
    }
    // Short runs of keys one after another, as a block: qweasdzxc, 123qwe!@#.
    for (const length of [3, 4]) {
      let count = 0;
      while (
        start + (count + 1) * length <= n &&
        runLike(
          joined(start + count * length, start + (count + 1) * length),
          false,
        )
      )
        count++;
      if (count >= 2)
        found.push({
          length: count * length,
          bits: RUN_BITS + Math.log2(length) + 4 * (count - 1),
          kind: "pattern",
        });
    }
    // A run with each character doubled: 112233, aabbcc.
    let pairs = 0;
    while (
      start + 2 * pairs + 1 < n &&
      folded[start + 2 * pairs] === folded[start + 2 * pairs + 1] &&
      (pairs === 0 ||
        runLike(
          Array.from(
            { length: pairs + 1 },
            (_, pair) => folded[start + 2 * pair],
          ).join(""),
        ))
    )
      pairs++;
    if (pairs >= 3)
      found.push({
        length: 2 * pairs,
        bits: RUN_BITS + Math.log2(pairs) + 1,
        kind: "pattern",
      });
    // A date: 15.03.1985, 1985-03-15, 15031985, 03/15/85.
    if (
      classes[start] === "digit" &&
      (start === 0 || classes[start - 1] !== "digit")
    )
      for (const length of dateLengths(joined(start, Math.min(n, start + 10))))
        found.push({ length, bits: DATE_BITS, kind: "other" });
    // The same character again and again.
    let repeat = 1;
    while (start + repeat < n && folded[start + repeat] === folded[start])
      repeat++;
    if (repeat >= 3)
      found.push({
        length: repeat,
        bits: plain[start] + Math.log2(repeat),
        kind: "pattern",
      });
    // A part typed earlier in the same password: two characters will do in scripts whose
    // characters are syllables or words.
    const shortest = classes[start] === "letter" ? 2 : 3;
    for (
      let length = Math.min(n - start, start, 32);
      length >= shortest;
      length--
    )
      if (joined(0, start).includes(joined(start, start + length))) {
        found.push({
          length,
          bits: Math.log2(start) + Math.log2(length) + 1,
          kind: "pattern",
        });
        break;
      }
    // A year.
    if (/^(19|20)\d\d$/.test(joined(start, start + 4)))
      found.push({ length: 4, bits: Math.log2(150), kind: "other" });
    // A phone number: 10 to 15 digits, written as people write them (+44, (415), 555-2671),
    // or bare and nearly the whole password. Anyone who knows the person knows it. Bare digits
    // inside other characters are just digits: random hex has runs of ten.
    const phone = /^\+?[\d(][\d\s().-]{8,22}\d/.exec(joined(start, n));
    if (phone && (start === 0 || classes[start - 1] !== "digit")) {
      const digits = phone[0].replace(/\D/g, "").length;
      const length = [...phone[0]].length;
      const written = /\D/.test(phone[0]);
      if (digits >= 10 && digits <= 15 && (written || n - length <= 2))
        found.push({ length, bits: PHONE_BITS, kind: "other" });
    }
    return found.map(({ length, bits, kind }) => ({
      from: start,
      bits,
      kind,
      to: start + length,
    })) as (Edge & { to: number })[];
  }

  // Where the characters other than spaces are.
  const typed = classes.flatMap((kind, index) =>
    kind === "space" ? [] : [index],
  );
  // Every guessable part, by where it starts: worked out once.
  const partsAt = Array.from(
    { length: n },
    (_, index) => parts(index) as (Edge & { to: number })[],
  );
  // Without spaces, text of another script is read character by character (scriptBits).
  const spaced = classes.includes("space");
  // A word of another script, between spaces, is one choice from a vocabulary, whatever its
  // characters count: the shorter the word, the fewer there are to choose from (nonLatinWord).
  // Not when it is itself a run or repeat, which stays as cheap as that.
  for (let start = 0; start < n; ) {
    let end = start;
    while (end < n && classes[end] === "letter") end++;
    if (
      spaced &&
      end > start &&
      (start === 0 || classes[start - 1] === "space") &&
      (end === n || classes[end] === "space")
    ) {
      let guessable = false;
      for (let index = start; index < end && !guessable; index++)
        guessable = partsAt[index].some(
          (part) => part.kind === "pattern" && part.to <= end,
        );
      if (!guessable) {
        const scale =
          nonLatinWord(chars.slice(start, end)) / plainBits(start, end);
        for (let index = start; index < end; index++) plain[index] *= scale;
      }
    }
    start = Math.max(end, start + 1);
  }

  // The cheapest path through the password: each step a character or a guessable part.
  const best: { bits: number; edge?: Edge }[] = Array.from(
    { length: n + 1 },
    () => ({ bits: Infinity }),
  );
  best[0].bits = 0;
  for (let index = 0; index < n; index++) {
    const here = best[index].bits;
    const step = here + plain[index];
    if (step < best[index + 1].bits)
      best[index + 1] = {
        bits: step,
        edge: { from: index, bits: plain[index], kind: "plain" },
      };
    for (const part of partsAt[index]) {
      const total = here + part.bits;
      if (total < best[part.to].bits)
        best[part.to] = { bits: total, edge: part };
    }
  }
  // The part that saves the most explains a weak password.
  let warning: PasswordWarning | undefined;
  let saved = 6;
  for (let index = n; index > 0; ) {
    const edge = best[index].edge!;
    const saving = plainBits(edge.from, index) - edge.bits;
    if (edge.kind !== "plain" && edge.kind !== "other" && saving > saved) {
      saved = saving;
      warning = edge.kind;
    }
    index = edge.from;
  }
  // Never more than random over the whole character set.
  return reading({
    bits: Math.min(best[n].bits, bruteForceBits(chars)),
    warning,
  });
}

/** log2 of the ASCII character set a password draws from: the classes it uses, whole. */
function poolBits(chars: string[]) {
  let pool = 0;
  if (chars.some((char) => /[a-z]/.test(char))) pool += 26;
  if (chars.some((char) => /[A-Z]/.test(char))) pool += 26;
  if (chars.some((char) => /[0-9]/.test(char))) pool += 10;
  if (chars.some((char) => /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/.test(char)))
    pool += 32;
  return Math.log2(Math.max(pool, 2));
}

/** The most bits any password of these characters could have: random over all their classes. */
function bruteForceBits(chars: string[]) {
  const other = chars.some((char) => /[^\x20-\x7e]/.test(char)) ? 100 : 0;
  const spaces = chars.some((char) => char === " ") ? 1 : 0;
  return chars.length * Math.log2(2 ** poolBits(chars) + other + spaces);
}

/**
 * Bits for a space-separated word in a script this estimate can't read, by its length: about
 * log2 of the everyday words that long. A Han character or Hangul syllable is a word, and a
 * common one: the few hundred people use are 8 bits; two make one of thousands of words, 11.
 * Kana are syllables too, but fewer: two make one of some 700 words, 9.5 bits. In alphabets,
 * words of one or two letters are a few dozen (он, да), 7 bits. Each character more roughly
 * doubles the choice, up to 13 bits.
 */
function nonLatinWord(word: string[]) {
  const length = word.length;
  if (word.some((char) => /[\p{Script=Han}\p{Script=Hangul}]/u.test(char)))
    return length === 1 ? 8 : Math.min(13, 9 + length);
  if (
    word.every((char) =>
      /[\p{Script=Hiragana}\p{Script=Katakana}ー]/u.test(char),
    )
  )
    return length === 1 ? 6 : Math.min(13, 7.5 + length);
  return length <= 2 ? 7 : Math.min(13, 6.5 + length);
}
/** A phone number of someone the person knows: a short targeted list. */
const PHONE_BITS = 24;

/** Long input is judged by its start: past this, every password here is strong or repeats. */
const MAX_ANALYSED = 128;

/**
 * Digits of every script as 0 to 9: ０９０ and ٠٩٠ are the same guesses as 090. Unicode keeps
 * each script's ten digits together, zero first, and blocks of them back to back.
 */
function asciiDigits(text: string) {
  return text.replace(/\p{Nd}/gu, (digit) => {
    let point = digit.codePointAt(0)!;
    let value = 0;
    while (/\p{Nd}/u.test(String.fromCodePoint(point - 1))) {
      point--;
      value++;
    }
    return String(value % 10);
  });
}

/** The estimate for a device password, as it will be used: normalized (account-argon2). */
export function passwordStrength(password: string): PasswordStrength {
  // Cut long input first: everything after is linear in it. Invisible characters (zero-width,
  // soft hyphens) and combining marks add nothing to guess.
  const start = password.trimStart().slice(0, MAX_ANALYSED * 4);
  const { bits, warning } = estimate(
    [...asciiDigits(normalizePassword(start.replace(/[\p{Cf}\p{M}]/gu, "")))]
      .slice(0, MAX_ANALYSED)
      .join(""),
  );
  const rounded = Math.floor(bits * 10) / 10;
  const strong = rounded >= MIN_DEVICE_PASSWORD_BITS;
  return { bits: rounded, strong, ...(!strong && warning ? { warning } : {}) };
}

/** Words in a suggested passphrase: 5 × 11 bits from the 2048 BIP39 English words. */
export const PASSPHRASE_WORDS = 5;

/**
 * A passphrase of random words, easy to type on a phone: 55 bits, more than the minimum. Drawn
 * again in the rare case the estimate underrates it, so the field always accepts it.
 */
export function suggestPassphrase(): string {
  const words = LangEn.wordlist();
  let phrase = "";
  for (let attempt = 0; attempt < 64; attempt++) {
    const picks = crypto.getRandomValues(new Uint16Array(PASSPHRASE_WORDS));
    // 2048 words: the low 11 bits of each draw pick one uniformly.
    phrase = [...picks].map((pick) => words.getWord(pick & 2047)).join(" ");
    if (passwordStrength(phrase).strong) break;
  }
  return phrase;
}
/** A change of character class in random characters: about where it falls and to which class. */
const CLASS_CHANGE_BITS = 2.5;
/** A letter in a run that reads like an English word. */
const WORD_LETTER_BITS = 3;
