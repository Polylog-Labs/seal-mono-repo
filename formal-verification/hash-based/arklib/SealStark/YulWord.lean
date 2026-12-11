module

public meta import Lean

/-! Interpret the straight-line word operations used by the verifier field
routines. Parse the source at elaboration time and emit ordinary BitVec
operations so the resulting program is checked by the kernel. -/

@[expose] public section

namespace SealStark.YulWord

abbrev Word := BitVec 256

declare_syntax_cat wordExpr
syntax num : wordExpr
syntax ident : wordExpr
syntax "end" : wordExpr
syntax ident "(" wordExpr ")" : wordExpr
syntax ident "(" wordExpr "," wordExpr ")" : wordExpr
syntax ident "(" wordExpr "," wordExpr "," wordExpr ")" : wordExpr
declare_syntax_cat wordStmt
syntax "let" ident ":=" wordExpr : wordStmt
syntax "let" "end" ":=" wordExpr : wordStmt
syntax ident ":=" wordExpr : wordStmt
syntax ident "(" wordExpr ")" : wordStmt
syntax ident "(" wordExpr "," wordExpr ")" : wordStmt
syntax "if" wordExpr "{" wordStmt* "}" : wordStmt
syntax "for" "{" wordStmt* "}" wordExpr "{" wordStmt* "}" "{" wordStmt* "}" : wordStmt
declare_syntax_cat wordProc
syntax "function" ident "(" ident,* ")" "->" ident "{" wordStmt* "}" : wordProc
syntax "function" ident "(" ident,* ")" "{" wordStmt* "}" : wordProc

open Lean Elab Term

/-- EVM MULMOD computes the full product before reducing it. -/
def mulmod (a b m : Word) : Word :=
  if m = 0 then 0 else BitVec.ofNat 256 (a.toNat * b.toNat % m.toNat)

private meta partial def expression (locals calls binary : List Name) (e : TSyntax `wordExpr) : TermElabM (TSyntax `term) := do
  match e with
  | `(wordExpr| $v:num) => `(($v : Word))
  | `(wordExpr| $v:ident) =>
    unless locals.contains v.getId do throwError "undeclared Yul variable {v}"
    pure ⟨v.raw⟩
  | `(wordExpr| $op:ident ($x:wordExpr)) =>
    unless calls.contains op.getId do throwError "unsupported Yul call {op}"
    let a ← expression locals calls binary x
    `(($op $a))
  | `(wordExpr| $op:ident ($x:wordExpr, $y:wordExpr, $z:wordExpr)) =>
    unless op.getId == `mulmod do throwError "unsupported Yul operation {op}"
    let a ← expression locals calls binary x
    let b ← expression locals calls binary y
    let c ← expression locals calls binary z
    `(mulmod $a $b $c)
  | `(wordExpr| $op:ident ($x:wordExpr, $y:wordExpr)) =>
    let a ← expression locals calls binary x
    let b ← expression locals calls binary y
    match op.getId.toString with
    | "add" => `(($a + $b))
    | "sub" => `(($a - $b))
    | "mul" => `(($a * $b))
    | "and" => `(($a &&& $b))
    | "or" => `(($a ||| $b))
    | "shl" => `(($b <<< ($a : Word).toNat))
    | "shr" => `(($b >>> ($a : Word).toNat))
    | "mod" => `((if $b = 0 then 0 else $a % $b))
    | _ =>
      unless binary.contains op.getId do throwError "unsupported Yul operation {op}"
      `(($op $a $b))
  | _ => throwUnsupportedSyntax

meta def stripLineComments (text : String) : String :=
  String.intercalate "\n" ((text.splitOn "\n").map fun line => (line.splitOn "//").head!)

meta def parseProc (env : Environment) (text : String) : Except String Syntax :=
  Parser.runParserCategory env `wordProc (stripLineComments text)

/-- End of the outermost brace-delimited body, allowing nested loop blocks. -/
private meta def throughBody (text : String) : Except String String := do
  let mut depth := 0
  let mut out := ""
  for c in text.toList do
    out := out.push c
    if c == '{' then depth := depth+1
    if c == '}' then
      if depth == 0 then throw "unexpected closing brace"
      depth := depth-1
      if depth == 0 then return out
  throw "unterminated Yul procedure"

meta def procedure (env : Environment) (text name : String) : Except String Syntax := do
  let start := "function " ++ name ++ "("
  let [_, rest] := (stripLineComments text).splitOn start
    | throw s!"expected one definition of {name}"
  parseProc env (start ++ (← throughBody rest))

/-- Extract just the vector carry test. Match the rest of the parsed procedure
against the two loops modeled by CalldataScan, including strides, loads and failure code. -/
meta def canonKernel (env : Environment) (text : String) : Except String Syntax := do
  let stx ← procedure env text "check_canon"
  let `(wordProc| function $_:ident ($_:ident, $_:ident) { $_:wordStmt
      for {} $_:wordExpr { $_:wordStmt } { $_:wordStmt $body:wordStmt* if $test:wordExpr { $_:wordStmt } }
      $_:wordStmt }) := stx | throw "unsupported canonicality loop structure"
  let stmts := String.intercalate "\n" (body.toList.map fun s => s.raw.reprint.getD "")
  let pred := test.raw.reprint.getD ""
  let expected ← parseProc env ("function check_canon(o,n) { let end := add(o,n) " ++
    "for {} iszero(gt(add(o,32),end)) { o := add(o,32) } { let w := bswapw(calldataload(o)) " ++
    stmts ++ " if " ++ pred ++ " { fail(2) } } " ++
    "for {} lt(o,end) { o := add(o,4) } { if iszero(lt(rd32(o),P)) { fail(2) } } }")
  unless stx == expected do throw "canonicality loop differs from modeled control flow"
  parseProc env ("function check_word(w) -> bad { " ++ stmts ++ " bad := " ++ pred ++ " }")

private meta def elabProc (stx : Syntax) (params ops : TSyntaxArray `ident) (binaryOps : TSyntaxArray `ident := #[]) : TermElabM Expr := do
  let `(wordProc| function $_:ident ($args:ident,*) -> $r:ident { $stmts:wordStmt* }) := stx
    | throwUnsupportedSyntax
  let args := args.getElems
  let calls := ops.toList.map (·.getId)
  let binary := binaryOps.toList.map (·.getId)
  let mut locals := r.getId :: (args ++ params).toList.map (·.getId)
  let mut bindings := #[]
  for s in stmts do
    let (v, e) ← match s with
      | `(wordStmt| let $v:ident := $e:wordExpr) =>
        if locals.contains v.getId then throwError "Yul variable {v} already declared"
        pure (v, e)
      | `(wordStmt| $v:ident := $e:wordExpr) =>
        unless locals.contains v.getId && !(params.toList.map (·.getId)).contains v.getId do
          throwError "assignment to an undeclared name or external constant {v}"
        pure (v, e)
      | _ => throwUnsupportedSyntax
    let rhs ← expression locals calls binary e
    bindings := bindings.push (v, rhs)
    locals := v.getId :: locals
  let mut body : TSyntax `term := ⟨r.raw⟩
  for (v, rhs) in bindings.reverse do
    body ← `(let $v : Word := $rhs; $body)
  let mut proc ← `(let $r : Word := 0; $body)
  for op in binaryOps.reverse do
    proc ← `(fun ($op : Word → Word → Word) => $proc)
  for op in ops.reverse do
    proc ← `(fun ($op : Word → Word) => $proc)
  for arg in (args ++ params).reverse do
    proc ← `(fun ($arg : Word) => $proc)
  elabTerm proc none

/-- External word constants and unary or binary operations supplied by the caller. -/
elab "yulWord% " name:str source:term " with " "[" params:ident,* "]" "[" ops:ident,* "]"
    : term => do
  let .lit (.strVal text) ← elabTerm source (some (mkConst ``String))
    | throwErrorAt source "expected the contents of a Yul source file"
  let .ok stx := procedure (← getEnv) text name.getString
    | throwErrorAt source "unsupported Yul procedure {name}"
  elabProc stx params.getElems ops.getElems

elab "yulWord2% " name:str source:term " with " "[" params:ident,* "]" "[" ops:ident,* "]" "[" binary:ident,* "]" : term => do
  let .lit (.strVal text) ← elabTerm source (some (mkConst ``String))
    | throwErrorAt source "expected the contents of a Yul source file"
  let .ok stx := procedure (← getEnv) text name.getString
    | throwErrorAt source "unsupported Yul procedure {name}"
  elabProc stx params.getElems ops.getElems binary.getElems

/-- Extract the word written by a straight-line serializer with one final
mstore at its destination parameter. The prefix may only compute local words. -/
elab "yulStoredWord% " name:str source:term " with " "[" ops:ident,* "]" : term => do
  let .lit (.strVal text) ← elabTerm source (some (mkConst ``String))
    | throwErrorAt source "expected the contents of a Yul source file"
  let .ok proc := procedure (← getEnv) text name.getString
    | throwErrorAt source "unsupported Yul serializer {name}"
  let `(wordProc| function $_:ident ($ptr:ident, $arg:ident) { $stmts:wordStmt* }) := proc
    | throwErrorAt source "expected destination and value parameters"
  let some last := stmts.back? | throwErrorAt source "missing Yul store"
  let `(wordStmt| $op:ident ($dest:ident, $value:wordExpr)) := last
    | throwErrorAt source "expected a final store"
  unless op.getId == `mstore && dest.getId == ptr.getId do
    throwErrorAt source "serializer must store at its destination parameter"
  let body := stmts.pop
  let result ← `(wordProc| function stored($arg) -> storedValue {
    $body:wordStmt* storedValue := $value })
  elabProc result #[] ops.getElems

structure TableLiteral where
  offset : Nat
  rows : Nat
  digits : Nat

/-- Read consecutive big-endian u32 entries from the Solidity runtime data literal.
Offsets are relative to the bytes copied after the leading STOP. Digit i of the
returned natural number encodes table entry i in radix 2^32. -/
elab "dataTable% " source:term " at " off:num "," count:num : term => do
  let .lit (.strVal text) ← elabTerm source (some (mkConst ``String))
    | throwErrorAt source "expected Solidity data source"
  let [_, tail] := (stripLineComments text).splitOn "bytes memory d = hex\""
    | throwErrorAt source "expected a unique data literal"
  let [hex, after] := tail.splitOn "\";" | throwErrorAt source "unterminated data literal"
  unless String.intercalate " " ((after.splitToList Char.isWhitespace).filter (!·.isEmpty)) ==
      "assembly { return(add(d, 32), mload(d)) } } }" do
    throwErrorAt source "unexpected data constructor return"
  let offset := 2*(1+off.getNat)
  unless hex.startsWith "00" && hex.length % 2 == 0 && offset + 8*count.getNat ≤ hex.length do
    throwErrorAt source "table outside data code"
  let digits := hex.toList.toArray
  let mut result := 0
  for j in [0:count.getNat] do
    let mut n := 0
    for k in [0:8] do
      let ch := digits[offset+8*(count.getNat-1-j)+k]!
      let v := if '0' ≤ ch && ch ≤ '9' then ch.toNat-'0'.toNat
        else if 'a' ≤ ch && ch ≤ 'f' then ch.toNat-'a'.toNat+10 else 16
      if v == 16 then throwErrorAt source "invalid hex digit"
      n := 16*n+v
    result := result*2^32+n
  return mkApp3 (mkConst ``TableLiteral.mk) (mkNatLit off.getNat) (mkNatLit count.getNat) (mkNatLit result)

elab "yulCanon% " source:term : term => do
  let .lit (.strVal text) ← elabTerm source (some (mkConst ``String))
    | throwErrorAt source "expected the contents of a Yul source file"
  match canonKernel (← getEnv) text with
  | .ok stx => elabProc stx #[] #[]
  | .error e => throwErrorAt source "{e}"

end SealStark.YulWord
