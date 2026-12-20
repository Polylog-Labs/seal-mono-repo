module

meta import SealPool.SplitRoot

public import SealStark.YulWord
public import SealStark.FieldConstants
public import SealStark.OpeningLayout
public import SealStark.TransactLayout
public import SealStark.ConsolidateLayout
meta import SealStark.FieldConstants
meta import SealStark.OpeningLayout
meta import SealStark.TransactLayout
meta import SealStark.ConsolidateLayout
import Lean

@[expose] public section

namespace SealStark.VerifierMul

open YulWord

def mul : Word → Word → Word → Word → Word :=
  yulWord% "ef_mul" (include_str "../../../crates/seal-core/src/evm/templates/ef_mul.yul") with [P, EF_OFF] []

def sqr : Word → Word → Word → Word :=
  yulWord% "ef_sqr" (include_str "../../../crates/seal-core/src/evm/templates/field.yul") with [P, EF_OFF] []

def swapWord : Word → Word :=
  yulWord% "bswapw" (include_str "../../../crates/seal-core/src/evm/templates/field.yul") with [] []

def swap32 : Word → Word :=
  yulWord% "bswap32" (include_str "../../../crates/seal-core/src/evm/templates/field.yul") with [] []

def read32 : Word → (Word → Word) → Word := fun o load =>
  (yulWord% "rd32" (include_str "../../../crates/seal-core/src/evm/templates/field.yul")
    with [] [bswap32, calldataload]) o swap32 load

def readExt : Word → (Word → Word) → Word := fun o load =>
  (yulWord% "rd_ef" (include_str "../../../crates/seal-core/src/evm/templates/field.yul")
    with [P, RINV] [bswapw, calldataload]) o 2130706433 1057030144 swapWord load

def carryMask : Word → Word :=
  yulCanon% (include_str "../../../crates/seal-core/src/evm/templates/field.yul")

def reverseIndex : Word → Word → Word :=
  yulWord% "revl" (include_str "../../../crates/seal-core/src/evm/templates/Verifier.sol.tmpl") with [LOG_LDE] []

def rootReverse32 : Word → Word :=
  yulWord% "rev32" (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol") with [] []

def rootReverse : Word → Word := fun x =>
  (yulWord% "revmax" (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol")
    with [LOG_MAX] [rev32]) x 24 rootReverse32

def rootStore (e : Word) : Word :=
  (yulStoredWord% "wr_le" (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol") with [bswapw]) e swapWord

def rootToMonty (e : Word) : Word :=
  (yulWord% "to_monty" (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol") with [R_MONTY, P] [])
    e 33554430 2130706433

def rootWideReduce : Word → Word → Word := fun a b =>
  (yulWord% "wide_red" (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol") with [P] []) a b 2130706433

def rootFoldPair (pa u wp : Word) (load : Word → Word) : Word :=
  (yulWord2% "fold2_raw" (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol")
    with [P, P3] [bswapw, mload] [wide_red]) pa u wp 2130706433 0x17d000003 swapWord load rootWideReduce

def rootPackedPair (a b u wp : Word) (load : Word → Word) : Word :=
  (yulWord2% "fold2" (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol")
    with [P] [mload] [wide_red]) a b u wp 2130706433 load rootWideReduce

def tableRead : Word → Word → Word → (Word → Word) → Word :=
  yulWord% "tab" (include_str "../../../crates/seal-core/src/evm/templates/field.yul") with [M_DATA] [mload]

def generatorPower : Word → Word → Word → (Word → Word → Word) → Word := fun n lo hi table =>
  (yulWord2% "gpow" (include_str "../../../crates/seal-core/src/evm/templates/Verifier.sol.tmpl")
    with [D_GL, D_GH, G_LO_MASK, G_LO_BITS, P] [] [tab]) n lo hi 1023 10 2130706433 table

def inverseExponent : Word → Word → (Word → Word) → Word :=
  yulWord% "gipow" (include_str "../../../crates/seal-core/src/evm/templates/Verifier.sol.tmpl")
    with [LOG_LDE] [gpow]

def powerTable : Bool → Bool → TableLiteral
  | false, false => dataTable% (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/TransactP100TData.sol") at 852, 1024
  | false, true => dataTable% (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/TransactP100TData.sol") at 4948, 512
  | true, false => dataTable% (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol") at 868, 1024
  | true, true => dataTable% (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol") at 4964, 1024

/-- Concatenated STARK, PCS and FRI domain separators at the front of the
runtime data image, as big-endian words following the leading STOP. -/
def seedTable : Bool → TableLiteral
  | false => dataTable% (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/TransactP100TData.sol") at 0, 213
  | true => dataTable% (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol") at 0, 217

/-- QS and QC are relative to the separately copied constraint-stage data.
The slices here use their absolute byte offsets after the leading STOP. -/
def quotientTable : Bool → Bool → TableLiteral
  | false, false => dataTable% (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/TransactP100TData.sol") at 21780, 8
  | false, true => dataTable% (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/TransactP100TData.sol") at 21812, 8
  | true, false => dataTable% (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol") at 19492, 8
  | true, true => dataTable% (include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol") at 19524, 8

theorem table_layout (c h : Bool) : (powerTable c h).offset = powerOffset c h ∧
    (powerTable c h).rows = powerRows c h ∧
    powerOffset c h + 4 * powerRows c h ≤ (if c then 9076 else 7012) := by
  cases c <;> cases h <;> decide

private meta def checkRegions (name sol key : String) (profile : Profile) (root : Bool) : IO Unit := do
  let layout := profile.layout
  let first := if root then
    "function transcript(cd, stp) { check_canon(add(cd, CD_TERMINALS), sub(CD_FRI_COMMITS, CD_TERMINALS)) check_canon(add(cd, CD_FINAL_POLY), mul(FINAL_LEN, 20))"
    else "function transcript(cd, pvp, stageAddr) { check_canon(add(cd, CD_OPENED), OPENED_BYTES) check_canon(add(cd, CD_FINAL_POLY), 20)"
  let normalized := String.intercalate " " ((sol.splitToList Char.isWhitespace).filter (!·.isEmpty))
  unless (normalized.splitOn "function transcript(").length == 2 && normalized.contains first do
    throw (IO.userError s!"{name} transcript does not begin with the verified checks")
  if root then
    let sampler := String.intercalate " " [
      "function t_obs_word(w) { let l := mload(M_TL) mstore(add(M_TB, l), w)",
      "mstore(M_TL, add(l, 32)) mstore(M_TC, 0) }",
      "function t_flush() { let d := keccak256(M_TB, mload(M_TL)) mstore(M_TB, d)",
      "mstore(M_TL, 32) mstore(M_TD, d) mstore(M_TC, 8) }",
      "function t_u32() -> v { let c := mload(M_TC) if iszero(c) { t_flush() c := 8 }",
      "v := and(shr(shl(5, sub(8, c)), mload(M_TD)), 0xffffffff) mstore(M_TC, sub(c, 1)) }",
      "function t_f() -> v { v := and(t_u32(), 0x7fffffff)",
      "for { } iszero(lt(v, P)) { } { v := and(t_u32(), 0x7fffffff) } }",
      "function t_ef() -> e { e := t_f() e := or(e, shl(51, t_f()))",
      "e := or(e, shl(102, t_f())) e := or(e, shl(153, t_f())) e := or(e, shl(204, t_f())) }"]
    let lookup := "t_obs_word(PREP_COMMIT) mstore(M_LA, t_ef()) mstore(M_LB, t_ef()) t_obs_cd(add(cd, 32), 32)"
    unless normalized.contains sampler && normalized.contains lookup do
      throw (IO.userError s!"{name}: settlement lookup sampler differs from the checked transcript")
  let failure := "function fail(code) { mstore(0, shl(224, ERR_SELECTOR)) mstore(4, code) revert(0, 36) }"
  unless (normalized.splitOn "function fail(").length == 2 && normalized.contains failure do
    throw (IO.userError s!"{name} field-check failure must revert")
  let openedAt := layout.start + 20 * layout.terminals
  let decl := if root then "uint256 constant " else "uint256 internal constant "
  let common := [("CD_OPENED", openedAt), ("NUM_OPENED", layout.opened),
    ("CD_FRI_COMMITS", openedAt + 20 * layout.opened), ("CD_FINAL_POLY", layout.finalAt),
    ("CD_POW", layout.finalAt + 20 * layout.finalCount)]
  let extra := if root then [("P", 2130706433), ("CD_TERMINALS", layout.start), ("NUM_TERMINALS", layout.terminals),
    ("FINAL_LEN", layout.finalCount), ("R_MONTY",33554430), ("LOG_MAX",24), ("NUM_QUERIES",rootQueries), ("POW_BITS",rootPowBits),
    ("GI4",rootGi4), ("GI8",rootGi8), ("SLOT_FRI0",24), ("NUM_FRI_ROUNDS",rootLogArities.length), ("NUM_HEIGHTS",rootHeights.length),
    ("D_HEIGHT",12632), ("D_ARITY",12944), ("D_FRIRO",13008), ("DATA0_LEN",16384)] else [("OPENED_BYTES", 20 * layout.opened)]
  unless root || (layout.terminals == 0 && layout.finalCount == 1) do
    throw (IO.userError s!"unexpected layout of {name}")
  let lines := (key.splitOn "\n").map (·.trimAscii.toString)
  if root then
    for (constant, addr) in [("M_AW", rootAlphaBase), ("M_W", rootLadderBase),
        ("M_ROW", rootRowBase), ("M_BW", rootWeightsBase)] do
      let hex := String.ofList (Nat.toDigits 16 addr)
      unless lines.contains s!"uint256 constant {constant} = 0x{hex};" do throw (IO.userError s!"{name}: unexpected root FRI memory layout")
  let direct : List (String × Nat) ← if root then pure [] else do
    let c : Bool := match profile with | .consolidate => true | _ => false
    let layout := directLeaves c
    let template : String := include_str "../../../crates/seal-core/src/evm/templates/merkle.yul"
    let specialized := (((stripLineComments template).replace "mul(list, 640)" "mul(list, shl(5, NUM_QUERIES))").replace
      "add(dq, 640)" "add(dq, shl(5, NUM_QUERIES))").replace "add(dq, 1280)" "add(dq, shl(6, NUM_QUERIES))"
    let block := String.intercalate " " ((specialized.splitToList Char.isWhitespace).filter (!·.isEmpty))
    unless normalized.contains block do
      throw (IO.userError s!"{name}: unexpected compressed authentication traversal")
    let base := bif c then "0x640" else "0x620"
    unless normalized.contains ("uint256 internal constant M_DATA = " ++ base ++ ";") &&
        normalized.contains ("if iszero(eq(extcodehash(data), DATA_CODEHASH)) { fail(11) } " ++
          "extcodecopy(data, M_DATA, 1, DATA_MAIN_LEN)") do
      throw (IO.userError s!"{name}: unexpected constant table copy")
    let draw := "for { let q := 0 } lt(q, NUM_QUERIES) { q := add(q, 1) } { mstore(add(M_IDX, shl(5, q)), and(t_u32(), sub(shl(LOG_LDE, 1), 1))) }"
    let tag := "let v := or(shl(8, mload(add(M_IDX, shl(5, i)))), i)"
    let perm := "let v := mload(add(M_PERM, shl(5, i))) let k := "
    let selection := "transcript(cd, pv, mul(ood, iszero(eq(stage, 1))))"
    let opening := "for { let q := 0 } lt(q, NUM_QUERIES) { q := add(q, 1) } { query_open(q) }"
    let [_, main] := normalized.splitOn selection | throw (IO.userError s!"{name}: ambiguous transcript call")
    unless main.contains opening && [draw,tag,perm ++ "shr(8, v)",perm ++ "shr(add(8, shift), v)"].all
        (fun site => normalized.contains site) do
      throw (IO.userError s!"{name}: direct query selection differs from the checked layout")
    unless normalized.contains "let x := mulmod(GEN, gpow(revl(idx)), P)" do
      throw (IO.userError s!"{name}: DEEP point differs from the bit-reversed LDE point")
    unless normalized.contains "let e := revl(idx)" &&
        normalized.contains "lh := sub(lh, la)" && normalized.contains
        "let t := gipow(shl(sub(sub(LOG_LDE, lh), la), and(e, sub(shl(lh, 1), 1))))" do
      throw (IO.userError s!"{name}: FRI inverse power indexing differs from the checked formula")
    let group := "sp := merkle3(calldataload(add(cd, 64)), calldataload(cd), calldataload(add(cd, 32)), sp)"
    let paths := layout.friPaths.zipIdx.map fun ((shift,height),i) =>
      s!"sp := merkle({3+i}, {shift}, {height}, calldataload(add(cd, add(CD_FRI_COMMITS, {32*i}))), sp)"
    let finish := "if iszero(eq(sp, add(cd, len))) { fail(1) }"
    unless normalized.contains (String.intercalate " " ([group] ++ paths ++ [finish])) do
      throw (IO.userError s!"{name}: Merkle calls differ from the checked key geometry")
    for i in [:layout.inputBytes.length] do
      unless normalized.contains s!"put_leaf({i}, q, keccak256(M_LC, LEAF_{i}_BYTES))" do
        throw (IO.userError s!"{name}: unexpected Merkle input tree {i}")
    let inputs := layout.inputBytes.zipIdx.map fun (size, i) => ("LEAF_" ++ toString i ++ "_BYTES", size)
    let rounds := layout.logArities.zipIdx.flatMap fun (a, i) =>
      [("LOG_ARITY_" ++ toString i, a), ("FRI_Q_" ++ toString i ++ "_BYTES", (2^a-1)*20+20)]
    pure <| [("CD_QUERIES",queryOffset c), ("CD_PER_QUERY",queryStride c), ("CD_SIBLINGS",siblingOffset c),
      ("DATA_OOD_OFF",bif c then 9076 else 7012), ("D_QS",bif c then 10416 else 14768),
      ("D_QC",bif c then 10448 else 14800), ("D_QS_LEN",32), ("D_QC_LEN",32),
      ("BABY",32), ("GIANT",bif c then 2 else 8), ("LOG_GIANT",bif c then 1 else 3),
      ("NUM_CHUNKS",8), ("W_CHUNK",10), ("OPEN_CHUNKS",bif c then 432 else 434),
      ("D_SEED_STARK",0), ("D_SEED_STARK_LEN",268), ("D_SEED_PCS",268), ("D_SEED_PCS_LEN",364),
      ("D_SEED_FRI",632), ("D_SEED_FRI_LEN",bif c then 236 else 220), ("POW_BITS",22), ("NUM_PUBLIC",bif c then 93 else 76),
      ("D_GL", powerOffset c false), ("D_GH", powerOffset c true),
      ("D_GL_LEN", 4*powerRows c false), ("D_GH_LEN", 4*powerRows c true),
      ("DATA_MAIN_LEN", bif c then 9076 else 7012), ("G_LO_BITS",10), ("G_LO_MASK",1023),
      ("GEN",3), ("LOG_LDE",layout.logLde), ("NUM_QUERIES",17), ("NUM_ROUNDS",layout.logArities.length), ("SALT_BYTES",20)] ++
      inputs ++ rounds
  for (field, value) in common ++ extra ++ direct do
    unless lines.contains (decl ++ field ++ " = " ++ toString value ++ ";") do
      throw (IO.userError s!"{name}: unexpected {field} in transcript layout")

private meta def checkRootRows (dir : System.FilePath) (stem sol : String) : IO Unit := do
  let normalized := String.intercalate " " ((sol.splitToList Char.isWhitespace).filter (!·.isEmpty))
  let linearTerm := String.intercalate " " [
    "even := add(even, mul(c, and(x, LIN_EVEN)))",
    "odd := add(odd, mul(c, and(x, LIN_ODD)))",
    "last := add(last, mul(c, shr(204, x)))"]
  unless (normalized.splitOn linearTerm).length == 3 do
    throw (IO.userError s!"{stem}: expected both OP_LIN term accumulations")
  let sites := [
    "uint256 internal constant EF_L1 = 0x1000000000000200000000000040000000000008000000000001;",
    "uint256 internal constant EF_K32 = 0x80ffffff0000101fffffe0000203fffffc0000407fffff8000080ffffff;",
    "uint256 internal constant EF_PL = 0x7f00000100000fe00000200001fc00000400003f800000800007f000001;",
    "case 1 { mstore(vp(and(shr(40, w), 0xffff)), ef_add(mload(vp(and(shr(24, w), 0xffff))), mload(vp(and(shr(8, w), 0xffff))))) }",
    "case 2 { mstore(vp(and(shr(40, w), 0xffff)), ef_sub(mload(vp(and(shr(24, w), 0xffff))), mload(vp(and(shr(8, w), 0xffff))))) }",
    "uint256 internal constant LIN_EVEN = 0x0001ffffffffffffc0000000000007ffffffffffff;",
    "uint256 internal constant LIN_ODD = 0xffffffffffffe0000000000003ffffffffffff8000000000000;",
    "uint256 internal constant LIN_MASK = 0x3fffffffffffffffffffffffff;",
    String.intercalate " " [
      "let v := mod(and(even, LIN_MASK), P)",
      "v := or(v, shl(51, mod(and(shr(51, odd), LIN_MASK), P)))",
      "v := or(v, shl(102, mod(shr(102, even), P)))",
      "v := or(v, shl(153, mod(shr(153, odd), P)))",
      "v := or(v, shl(204, mod(last, P)))",
      "mstore(vp(and(shr(40, w), 0xffff)), v)"],
    "function store_wide5(p, e) { let l0 := and(e, 0x7ffffffffffff) let l1 := and(shr(51, e), 0x7ffffffffffff) let l2 := and(shr(102, e), 0x7ffffffffffff) let l3 := and(shr(153, e), 0x7ffffffffffff) let l4 := shr(204, e) for { let end := add(p, 320) } lt(p, end) { p := add(p, 64) } { mstore(p, or(or(l0, shl(85, l1)), shl(170, l2))) mstore(add(p, 32), or(l3, shl(85, l4))) let t := l4 l4 := l3 l3 := l2 l2 := addmod(l1, sub(P, t), P) l1 := l0 l0 := t } }",
    "let b := mload(add(M_BETA, shl(5, r))) let la := tab(D_ARITY, r) for { let l := 0 } lt(l, la) { l := add(l, 1) } { store_wide5(add(M_BW, mul(320, add(mul(3, r), l))), b) b := ef_sqr(b) }",
    "let f := to_monty(mload(M_RO))",
    "uint256 internal constant P3 = 0x17d000003;",
    "calldatacopy(M_ROW, sp, mul(20, pos)) wr_le(add(M_ROW, mul(20, pos)), f) calldatacopy(add(M_ROW, mul(20, add(pos, 1))), add(sp, mul(20, pos)), mul(20, sub(sub(shl(la, 1), 1), pos)))",
    "f := fri_fold(la, shr(la, revmax(idx)), add(M_BW, mul(960, r)))",
    String.intercalate " " [
      "for { let j := 1 } lt(j, 4) { j := add(j, 1) } {",
      "let q := add(add(M_W, 64), shl(6, j))",
      "store_wide5(add(M_AW, mul(320, j)), w2p(mload(q), mload(add(q, 32))))",
      "}"],
    String.intercalate " " [
      "function horner_v(s, n) -> r {",
      "let p := vp(s)",
      "for { } gt(n, 3) { } {",
      "n := sub(n, 4)",
      "let q := add(p, shl(5, n))",
      "let A, B := p2w(mload(q))",
      "A, B := macw(mload(add(q, 32)), M_AW, A, B)",
      "A, B := macw(mload(add(q, 64)), add(M_AW, 320), A, B)",
      "A, B := macw(mload(add(q, 96)), add(M_AW, 640), A, B)",
      "A, B := macw(r, add(M_AW, 960), A, B)",
      "r := wide_red(A, B)",
      "}",
      "for { } n { } {",
      "n := sub(n, 1)",
      "let A, B := p2w(mload(add(p, shl(5, n))))",
      "A, B := macw(r, M_AW, A, B)",
      "r := wide_red(A, B)",
      "}",
      "}"],
    String.intercalate " " [
      "function fri_fold(la, e, wp) -> f {",
      "let u := gipow(e)",
      "let a := fold2_raw(M_ROW, u, wp)",
      "if eq(la, 1) { f := ef_mulb(a, tab(D_INV2, 1)) leave }",
      "let b := fold2_raw(add(M_ROW, 40), mulmod(u, GI4, P), wp)",
      "let u2 := mulmod(u, u, P)",
      "let ab := fold2(a, b, u2, add(wp, 320))",
      "if eq(la, 2) { f := ef_mulb(ab, tab(D_INV2, 2)) leave }",
      "if iszero(eq(la, 3)) { fail(7) }",
      "let t := mulmod(u, GI8, P)",
      "let c := fold2_raw(add(M_ROW, 80), t, wp)",
      "let d := fold2_raw(add(M_ROW, 120), mulmod(t, GI4, P), wp)",
      "let cd2 := fold2(c, d, mulmod(u2, GI4, P), add(wp, 320))",
      "f := ef_mulb(fold2(ab, cd2, mulmod(u2, u2, P), add(wp, 640)), tab(D_INV2, 3))",
      "}"],
    "extcodecopy(data0, add(M_DATA, 0), 1, DATA0_LEN)",
    "mstore(add(M_IDX, shl(5, q)), and(t_u32(), sub(shl(LOG_MAX, 1), 1)))",
    "let v := or(shl(8, mload(add(M_IDX, shl(5, i)))), i)",
    "let ri := revmax(mload(add(M_IDX, shl(5, q))))",
    "gpow(shl(sub(LOG_MAX, h), and(ri, sub(shl(h, 1), 1))))",
    "let la := tab(D_ARITY, r) let pos := and(idx, sub(shl(la, 1), 1))",
    "mstore(dig(add(SLOT_FRI0, r), q), keccak256(M_ROW, mul(20, shl(la, 1)))) idx := shr(la, idx)",
    "let hi := tab(D_FRIRO, r) if hi { f := ef_add(f, to_monty(ef_mul(mload(add(M_BA, shl(5, r))), mload(add(M_RO, shl(5, sub(hi, 1))))))) }",
    "shift := add(shift, tab(D_ARITY, r)) dups(add(SLOT_FRI0, r), shift)",
    "shift := add(shift, tab(D_ARITY, r)) sp := merkle(add(SLOT_FRI0, r), shift, sub(LOG_MAX, shift),",
    "let k := shr(add(8, shift), v) if iszero(eq(k, last)) { mstore(wp, k) mstore(add(wp, 32), mload(dig(slot, and(v, 0xff))))"]
  for site in sites do
    unless normalized.contains site do throw (IO.userError s!"{stem}: unexpected root query code at {site}")
  let injectCases := rootHeights.tail.zipIdx.map fun (height, i) =>
    let four := (List.range 4).map fun t =>
      s!"inject_tree(end, {64+32*t}, {rootInputSlot t (i+1)})"
    s!"case {height} \{ {String.intercalate " " four} }"
  let inject := "function inject(h, end) { switch h " ++ String.intercalate " " injectCases ++ " default { } }"
  let injectTree := "function inject_tree(end, b, slot) { " ++
    "for { let rp := M_LIST } lt(rp, end) { rp := add(rp, 192) } { let p := add(rp, b) " ++
    "mstore(p, h2(mload(p), mload(dig(slot, mload(add(rp, 32)))))) } }"
  unless normalized.contains inject && normalized.contains injectTree &&
      normalized.contains "end := wp inject(sub(sub(LOG_MAX, level), 1), end)" &&
      normalized.contains "mstore(add(wp, 32), mload(add(rp, 32))) mstore(wp, shr(1, k))" do
    throw (IO.userError s!"{stem}: unexpected input MMCS injection")
  let data := stripLineComments (← IO.FS.readFile (dir / "generated" / (stem ++ "Data.sol")))
  let [part, _] := data.splitOn ("contract " ++ stem ++ "Data1 {")
    | throw (IO.userError s!"{stem}: expected split root data")
  let [head, lit] := part.splitOn "bytes memory d = hex\""
    | throw (IO.userError s!"{stem}: missing first data literal")
  let [hex, tail] := lit.splitOn "\";" | throw (IO.userError s!"{stem}: unterminated data literal")
  unless head.contains ("contract " ++ stem ++ "Data0 {") && hex.startsWith "00" &&
      hex.length == (16384+1)*2 &&
      String.intercalate " " ((tail.splitToList Char.isWhitespace).filter (!·.isEmpty)) ==
        "assembly { return(add(d, 32), mload(d)) } } }" do
    throw (IO.userError s!"{stem}: unexpected first root data image")
  -- Each D_SLOT triple ends with a projection shift. Check every tree, including
  -- the four lower-height rows injected from the end of each query's calldata.
  let shifts := (List.range 4).flatMap fun t => rootHeights.zipIdx.map fun (h, i) =>
    (12656 + 4 * (3 * rootInputSlot t i + 2), [24 - h])
  for (offset, entries) in [(12632,rootHeights),(12944,rootLogArities),(13008,rootRollIn),
      (6524 + 32*4,[rootGi8]),(6524 + 64*4,[rootGi4])] ++ shifts do
    let expected := String.join (entries.map fun n =>
      let digits := Nat.toDigits 16 n
      String.ofList (List.replicate (8-digits.length) '0' ++ digits))
    unless ((hex.drop (2*(1+offset))).take expected.length).toString == expected do
      throw (IO.userError s!"{stem}: unexpected u32 table at byte {offset}")

/-- Check that the generated direct, constraint and settlement sources use this
body and parameterization. Lake tracks the template and contract source tree. -/
private meta def checkContract (env : Lean.Environment) (dir : System.FilePath) (templates : List (String × Lean.Syntax)) (name constants : String)
    (root : Bool) (profile : Option Profile) : IO Unit := do
  let sol ← IO.FS.readFile (dir / (name ++ ".sol"))
  let key ← IO.FS.readFile (dir / "generated" / (constants ++ ".sol"))
  let sol := stripLineComments sol
  let key := stripLineComments key
  if root then checkRootRows dir (constants.dropEnd "Constants".length).toString sol
  if let some p := profile then checkRegions name sol key p root
  if name.contains "Constraints" then
    let normalized := String.intercalate " " ((sol.splitToList Char.isWhitespace).filter (!·.isEmpty))
    let leaves := "for { let i := 0 } lt(i, NUM_CHUNKS) { i := add(i, 1) } { " ++
      "for { let k := 0 } lt(k, 5) { k := add(k, 1) } { " ++
      "mstore(add(M_CH, shl(5, add(mul(5, i), k))), rd_ef(mul(20, add(OPEN_CHUNKS, add(mul(W_CHUNK, i), k))))) } }"
    unless normalized.contains "extcodecopy(data, M_DATA, add(1, DATA_OOD_OFF), DATA_OOD_LEN)" &&
        normalized.contains (leaves ++ " ood() return(M_ACC, 96)") do
      throw (IO.userError s!"{name}: unexpected constraint-stage data copy or quotient lane layout")
  for (op, template) in templates do
    unless (procedure env sol op).toOption == some template do
      throw (IO.userError s!"{name} differs from the verified {op} template")
  let offset := "uint256 internal constant EF_OFF = 0x1f8080007f0000008;"
  let prime := if root then "uint256 constant P = 2130706433;" else
    "uint256 internal constant P = 2130706433;"
  let imports := if root then "import " else "import { " ++ constants ++ " } from "
  let inverse := if root then "uint256 constant RINV = 1057030144;" else
    "uint256 internal constant RINV = 1057030144;"
  unless key.contains prime && key.contains inverse && (if root then sol else key).contains offset &&
      sol.contains (imports ++ "\"./generated/" ++ constants ++ ".sol\";") do
    throw (IO.userError s!"{name} differs from the verified field parameters")
  let hex (n : Nat) := String.ofList (Nat.toDigits 16 n)
  let decl := if root then "uint256 constant " else "uint256 internal constant "
  for i in List.finRange 8 do
    let word := hex (FieldConstants.frobenius i)
    let padded := "".pushn '0' (64 - word.length) ++ word
    let coeff := (if i.val % 2 == 0 then "FROB_A" else "FROB_B") ++ toString (i.val / 2 + 1)
    unless key.contains s!"{decl}{coeff} = 0x{padded};" do
      throw (IO.userError s!"{name} differs from the verified Frobenius constant {coeff}")
  for (lane, value) in [("EF_L1", 1), ("EF_K32", 2^32 - 2130706433), ("EF_PL", 2130706433)] do
    let word := hex ((List.range 5).foldl (fun acc i => acc + value * 2^(51*i)) 0)
    unless (if root then sol else key).contains s!"uint256 internal constant {lane} = 0x{word};" do
      throw (IO.userError s!"{name} differs from the verified lane constant {lane}")


/-- Immutable preprocessed input root of the 16-slot key. -/
def root16PreprocessedHex : Option String := do
  let key := include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Constants.sol"
  let [_, tail] := key.splitOn "uint256 constant PREP_COMMIT = " | none
  (tail.splitOn ";").head?

/-- Check the generated split-route glue around the shared Merkle checkers.
The EVM semantics of the checked code remain a refinement obligation. -/
private meta def checkSplitRoot (dir templates : System.FilePath) : IO Unit := do
  let normalize (s : String) := String.intercalate " "
    (((stripLineComments s).splitToList Char.isWhitespace).filter (!·.isEmpty))
  let source := normalize (← IO.FS.readFile (dir / "RootVerifierTransact16P100.sol"))
  let key := normalize (← IO.FS.readFile (dir / "generated" / "RootTransact16P100Constants.sol"))
  for (name, value) in [("NUM_QUERIES", SealPool.SplitRoot.queries), ("LOG_MAX", 24),
      ("NUM_INPUT_SLOTS", SealPool.SplitRoot.columns false),
      ("SLOT_FRI0", SealPool.SplitRoot.columns false),
      ("D_SLOT", 12656), ("D_SLOT_LEN", 12 * SealPool.SplitRoot.columns false),
      ("NUM_FRI_ROUNDS", SealPool.SplitRoot.columns true),
      ("CD_QUERIES", rootQueryOffset), ("PER_QUERY", rootQueryStride),
      ("CD_SIBLINGS", SealPool.SplitRoot.prefixSize)] do
    unless key.contains s!"uint256 constant {name} = {value};" do
      throw (IO.userError s!"split root: unexpected {name}")
  for (name, addr) in [("M_IDX", rootIndexBase), ("M_PERM", rootPermutationBase)] do
    let hex := String.ofList (Nat.toDigits 16 addr)
    unless key.contains s!"uint256 constant {name} = 0x{hex};" do
      throw (IO.userError s!"split root: unexpected index memory layout at {name}")
  let draw := "for { let q := 0 } lt(q, NUM_QUERIES) { q := add(q, 1) } { " ++
    "mstore(add(M_IDX, shl(5, q)), and(t_u32(), sub(shl(LOG_MAX, 1), 1))) }"
  unless source.contains draw &&
      source.contains "transcript(cd, st) if eq(stage, 1)" &&
      source.contains "if eq(stage, 3) { return(M_IDX, shl(5, NUM_QUERIES)) }" do
    throw (IO.userError "split root: transcript query stores differ from the 24-bit draw loop")
  let sort := "function sort_queries() { " ++
    "for { let i := 0 } lt(i, NUM_QUERIES) { i := add(i, 1) } { " ++
    "let pi := add(M_PERM, shl(5, i)) let v := or(shl(8, mload(add(M_IDX, shl(5, i)))), i) " ++
    "for { } gt(pi, M_PERM) { pi := sub(pi, 32) } { let u := mload(sub(pi, 32)) " ++
    "if lt(u, v) { break } mstore(pi, u) } mstore(pi, v) } }"
  let scan := "function dups(slot, shift) { let last := not(0) let ld := 0 " ++
    "for { let i := 0 } lt(i, NUM_QUERIES) { i := add(i, 1) } { " ++
    "let v := mload(add(M_PERM, shl(5, i))) let k := shr(add(8, shift), v) " ++
    "let d := mload(dig(slot, and(v, 0xff))) " ++
    "if eq(k, last) { if iszero(eq(d, ld)) { fail(9) } } last := k ld := d } }"
  let allDups := "function all_dups() { " ++
    "for { let s := 0 } lt(s, NUM_INPUT_SLOTS) { s := add(s, 1) } { " ++
    "dups(s, tab(D_SLOT, add(mul(3, s), 2))) } let shift := 0 " ++
    "for { let r := 0 } lt(r, NUM_FRI_ROUNDS) { r := add(r, 1) } { " ++
    "shift := add(shift, tab(D_ARITY, r)) dups(add(SLOT_FRI0, r), shift) } }"
  unless source.contains sort && source.contains scan && source.contains allDups &&
      source.contains ("function dig(slot, q) -> p { " ++
        "p := add(M_DIG, shl(5, add(mul(slot, NUM_QUERIES), q))) }") &&
      source.contains ("function tab(off, i) -> v { " ++
        "v := shr(224, mload(add(add(M_DATA, off), shl(2, i)))) }") do
    throw (IO.userError "split root: sorting, duplicate row checks or table access changed")
  let pathEntry := normalize (← IO.FS.readFile (templates / "path_entry.sol.tmpl"))
  let checks := normalize (← IO.FS.readFile (templates / "path_checks.yul"))
  let claims := normalize (← IO.FS.readFile (templates / "path_claims.yul"))
  let traversal := "let sp := merkle_inputs(add(cd, CD_SIBLINGS)) " ++
    "sp := merkle_fri(sp, add(cd, CD_FRI_COMMITS)) if iszero(eq(sp, add(cd, len))) { fail(1) }"
  unless source.contains pathEntry &&
      source.contains (checks ++ " if lt(len, CD_SIBLINGS) { fail(1) }") &&
      source.contains ("sort_queries() all_dups() " ++ claims ++ " " ++ traversal) do
    throw (IO.userError "split root: stage routing or cache code differs from the templates")
  let inputRootBytes := 32 * SealPool.SplitRoot.roots false
  unless claims.contains "let indices := shl(5, NUM_QUERIES)" &&
      claims.contains s!"mcopy(add(scratch, {inputRootBytes}), M_IDX, indices)" &&
      claims.contains "let roots := shl(5, NUM_FRI_ROUNDS)" &&
      claims.contains "mcopy(add(scratch, roots), M_IDX, indices)" &&
      checks.contains "calldatacopy(M_IDX, add(cd, roots), indices)" &&
      checks.contains "if shr(LOG_MAX, mload(add(M_IDX, shl(5, q)))) { fail(1) }" do
    throw (IO.userError "split root: claim copies or path index bounds changed")
  unless source.contains s!"calldatacopy(scratch, cd, {inputRootBytes})" &&
      source.contains s!"let roots := {inputRootBytes} let slots := NUM_INPUT_SLOTS" &&
      source.contains "let cd := proof.offset let len := proof.length mstore(M_CD, cd)" &&
      source.contains "p := add(M_DIG, shl(5, add(mul(slot, NUM_QUERIES), q)))" &&
      source.contains "sp := merkle(add(SLOT_FRI0, r), shift, sub(LOG_MAX, shift), calldataload(add(roots, shl(5, r))), sp)" do
    throw (IO.userError "split root: unexpected proof offsets or digest layout")

/-- Check the two public layouts read by the direct verifier models.
These comparisons guard against source changes. They are not a proof
of compiled Solidity behavior. -/
private meta def checkPublicInputs (dir : System.FilePath) : IO Unit := do
  let normalize (s : String) := String.intercalate " "
    (((stripLineComments s).splitToList Char.isWhitespace).filter (!·.isEmpty))
  let common := [
    "function root(uint256[N] calldata pv) internal pure returns (bytes32) { return _digest(pv, ROOT); }",
    "function nullifier(uint256[N] calldata pv, uint256 i) internal pure returns (bytes32) { return _digest(pv, NF + DIGEST * i); }",
    "if (pv[SCOPE + i] != expected[i]) return false;",
    "if (pv[CTX + i] != expected[i]) return false;",
    "for (uint256 i = 0; i < DIGEST; ++i) { word = (word << 32) | pv[offset + i]; } digest = bytes32(word);"]
  let cons := normalize (← IO.FS.readFile (dir / "ConsolidatePV.sol"))
  let offsets := [("N", ConsolidateLayout.width), ("ROOT", ConsolidateLayout.root),
    ("NF", ConsolidateLayout.nullifiers), ("CM_OUT", ConsolidateLayout.commitment),
    ("CTX", ConsolidateLayout.context), ("SCOPE", ConsolidateLayout.scope),
    ("N_IN", 8), ("DIGEST", 8)]
  for (name, value) in offsets do
    unless cons.contains s!"uint256 internal constant {name} = {value};" do
      throw (IO.userError s!"ConsolidatePV: unexpected {name}")
  let consolidation := common ++ [
    "uint256 internal constant P = 2_130_706_433;",
    "for (uint256 i = 0; i < N; ++i) { if (pv[i] >= P) revert NonCanonicalValue(i); }",
    "function commitment(uint256[N] calldata pv) internal pure returns (bytes32) { return _digest(pv, CM_OUT); }",
    "for (uint256 i = 0; i < TransactPV.SCOPE_LIMBS; ++i) { if (pv[SCOPE + i] != expected[i]) return false; }",
    "for (uint256 i = 0; i < 8; ++i) { if (pv[CTX + i] != expected[i]) return false; }"]
  unless consolidation.all (fun selector => cons.contains selector) do
    throw (IO.userError "ConsolidatePV: unexpected public value selector")
  let source := normalize (← IO.FS.readFile (dir / "TransactPV.sol"))
  let fields := [("N", TransactLayout.width), ("ROOT", TransactLayout.root),
    ("NF", TransactLayout.nullifiers), ("CM_OUT", TransactLayout.commitments),
    ("PUB_ASSET", TransactLayout.asset), ("PUBLIC_OUT", TransactLayout.payout),
    ("CTX", TransactLayout.context), ("SCOPE", TransactLayout.scope),
    ("REFUND", TransactLayout.refund), ("N_IN", 2), ("N_OUT", 3),
    ("DIGEST", 8), ("ASSET_LIMBS", 6), ("ASSET_LIMB_BITS", 27),
    ("SHARE_LIMBS", 8), ("SHARE_LIMB_BITS", 16), ("CTX_LIMBS", 8), ("SCOPE_LIMBS", 5)]
  for (name, value) in fields do
    unless source.contains s!"uint256 internal constant {name} = {value};" do
      throw (IO.userError s!"TransactPV: unexpected {name}")
  let selectors := common ++ [
    "function commitment(uint256[N] calldata pv, uint256 j) internal pure returns (bytes32) { return _digest(pv, CM_OUT + DIGEST * j); }",
    "function refund(uint256[N] calldata pv) internal pure returns (bool) { return pv[REFUND] != 0; }",
    "uint256 limb = pv[PUB_ASSET + i]; if (limb >> ASSET_LIMB_BITS != 0) revert NonCanonicalLimb(PUB_ASSET + i); id |= limb << (ASSET_LIMB_BITS * i);",
    "uint256 limb = pv[PUBLIC_OUT + i]; if (limb >> SHARE_LIMB_BITS != 0) revert NonCanonicalLimb(PUBLIC_OUT + i); shares |= limb << (SHARE_LIMB_BITS * i);"]
  unless selectors.all (fun selector => source.contains selector) do
    throw (IO.userError "TransactPV: unexpected public value selector")
  let packed := normalize (← IO.FS.readFile (dir / "../settlement/BatchSettlement.sol"))
  let decoder := String.intercalate " " [
    "let source := add(packed.offset, mul(rowIndex, ROW_BYTES))",
    "for { let i := 0 } lt(i, 76) { i := add(i, 4) } {",
    "let word := shr(128, calldataload(add(source, shl(2, i))))",
    "let mask := 0x00ff00ff00ff00ff00ff00ff00ff00ff",
    "word := or(shl(8, and(word, mask)), and(shr(8, word), mask))",
    "mask := 0x0000ffff0000ffff0000ffff0000ffff",
    "word := or(shl(16, and(word, mask)), and(shr(16, word), mask))",
    "let x0 := shr(96, word) let x1 := and(shr(64, word), 0xffffffff)",
    "let x2 := and(shr(32, word), 0xffffffff) let x3 := and(word, 0xffffffff)",
    "if iszero(and(and(lt(x0, P), lt(x1, P)), and(lt(x2, P), lt(x3, P)))) { invalidLimb := 1 break }",
    "let destination := add(pv, shl(5, i))",
    "mstore(destination, mulmod(x0, INVERSE_MONTGOMERY, P))",
    "mstore(add(destination, 32), mulmod(x1, INVERSE_MONTGOMERY, P))",
    "mstore(add(destination, 64), mulmod(x2, INVERSE_MONTGOMERY, P))",
    "mstore(add(destination, 96), mulmod(x3, INVERSE_MONTGOMERY, P))"]
  unless packed.contains decoder && packed.contains "uint256 private constant ROW_BYTES = 304;" &&
      packed.contains "INVERSE_MONTGOMERY = 1_057_030_144;" &&
      packed.contains "uint256 private constant P = 2_130_706_433;" &&
      packed.contains "if (invalidLimb != 0) revert InvalidBatch();" do
    throw (IO.userError "BatchSettlement: unexpected packed slot reader")

run_cmd
  let template : String := include_str "../../../crates/seal-core/src/evm/templates/ef_mul.yul"
  let env ← Lean.getEnv
  let field : String := include_str "../../../crates/seal-core/src/evm/templates/field.yul"
  let .ok mulProc := procedure env template "ef_mul" | throwError "invalid ef_mul template"
  let mut templates := [("ef_mul", mulProc)]
  for op in ["ef_sqr", "bswapw", "bswap32", "rd32", "rd_ef", "check_canon", "ef_red", "ef_add",
      "ef_sub", "ef_mulb", "ef_frob", "ef_inv", "wide_red", "finv"] do
    let .ok proc := procedure env field op | throwError "invalid {op} template"
    templates := (op, proc) :: templates
  -- FieldInverse.loop models this control flow.
  let .ok finv := parseProc env ("function finv(x) -> y { if iszero(x) { fail(10) } y := 1 " ++
      "let e := sub(P, 2) for { } e { } { if and(e, 1) { y := mulmod(y, x, P) } " ++
      "x := mulmod(x, x, P) e := shr(1, e) } }") | throwError "invalid finv model"
  unless (procedure env field "finv").toOption == some finv do
    throwError "finv differs from the modeled loop"
  let some parent := (System.FilePath.mk (← Lean.getFileName)).parent
    | throwError "missing source directory"
  let dir := parent / "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers"
  checkPublicInputs dir
  let direct : String := include_str "../../../crates/seal-core/src/evm/templates/Verifier.sol.tmpl"
  let mut directOps := templates
  for (op, src) in [("revl", direct), ("gpow", direct), ("gipow", direct), ("tab", field)] do
    let .ok proc := procedure env src op | throwError "invalid {op} template"
    directOps := (op, proc) :: directOps
  for (stem, profile) in [("Transact", Profile.transact), ("Consolidate", .consolidate)] do
    for role in ["Verifier", "Constraints"] do
      let checked := if role == "Verifier" then directOps else templates
      checkContract env dir checked (stem ++ role ++ "P100T") (stem ++ "P100TConstants") false
        (if role == "Verifier" then some profile else none)
  let rootSource : String := include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol"
  let mut rootOps := templates
  for op in ["rev32", "revmax", "fold2_raw", "fold2", "wr_le", "to_monty"] do
    let .ok proc := procedure env rootSource op | throwError "invalid settlement verifier routine {op}"
    rootOps := (op, proc) :: rootOps
  checkContract env dir rootOps "RootVerifierTransact16P100" "RootTransact16P100Constants" true
    (some .root16)

  checkSplitRoot dir (parent / "../../../crates/seal-agg/src/evm")

end SealStark.VerifierMul
