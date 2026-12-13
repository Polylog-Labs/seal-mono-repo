import Lean.Data.Json.FromToJson.Basic
import VCVio.Algorithms.Keccak
import SealStark.KAbsorb
import SealStark.TraceZeta
import SealStark.PackedSettlementDecode
import SealStark.CompressedQueries
import SealStark.QuotientVerifier
import SealStark.RootDuplicateRows

/-! Replay all compressed authentication from genuine Rust proof fixtures
using VCVio's executable EVM Keccak. Recompute challenges from public inputs,
calldata and the generated verifier's domain separators.
DEEP evaluation and CompPoly field arithmetic reconstruct omitted FRI values.
The frontier checker consumes the entire sibling stream. -/

open Lean SealPool.OpeningBinding SealPool.SparseOpenings SealStark
open SealStark.CompressedQueries SealStark.VerifierMul

private def decodeHex (s : String) : Except String (Array UInt8) := do
  unless s.startsWith "0x" do throw "expected hexadecimal calldata"
  let digits := s.toList.toArray
  unless digits.size % 2 = 0 do throw "truncated calldata hex"
  let nibble (c : Char) : Except String Nat :=
    if '0' ≤ c && c ≤ '9' then pure (c.toNat-'0'.toNat)
    else if 'a' ≤ c && c ≤ 'f' then pure (c.toNat-'a'.toNat+10)
    else throw "invalid calldata hex digit"
  let mut out := #[]
  for i in [1:digits.size/2] do
    let a ← nibble digits[2*i]!
    let b ← nibble digits[2*i+1]!
    out := out.push (16*a+b).toUInt8
  return out

private def keccak (b : Bytes) : Digest :=
  let d := VCVio.Algorithms.Keccak.keccak256 ⟨b.toArray⟩
  Vector.ofFn fun i => d[i.val]!

private def digestAt (cd : Array UInt8) (off : Nat) : Digest :=
  Vector.ofFn fun i => cd[off+i.val]!

open KoalaBear CompPoly.Extension ClientFri

private def challengeValue (name : String) (value : Json) : Except String Ext5 := do
  let a ← (← value.getArr?).mapM Json.getNat?
  unless a.size = 5 && a.all (· < fieldSize) do throw s!"invalid {name}"
  return Ext.ofFn (P := ext5Params) fun i => (a[i.val]! : KoalaBear.Field)

private def challenge (obj : Json) (name : String) : Except String Ext5 :=
  obj.getObjVal? name >>= challengeValue name

private def le32 (n : Nat) : Array UInt8 :=
  (Array.range 4).map fun i => (n >>> (8*i)).toUInt8

private structure Transcript where
  buffer : Array UInt8
  wordsLeft : Nat := 0

private abbrev Replay := StateT Transcript (Except String)

private def observe (bytes : Array UInt8) : Replay Unit := do
  modify fun t => ⟨t.buffer ++ bytes, 0⟩

private def flush : Replay Unit := do
  let d := VCVio.Algorithms.Keccak.keccak256 ⟨(← get).buffer⟩
  set (Transcript.mk d.data 8)

/-- The verifier consumes the least significant 32-bit word first. After
flushing, the digest is also the input prefix for the next observation. -/
private def word : Replay Nat := do
  if (← get).wordsLeft = 0 then flush
  let t ← get
  let offset := 4*(t.wordsLeft-1)
  let v := (List.range 4).foldl (fun acc i => acc*256+t.buffer[offset+i]!.toNat) 0
  set {t with wordsLeft := t.wordsLeft-1}
  return v

private partial def lane : Replay KoalaBear.Field := do
  let v := (← word) % 2^31
  if v < fieldSize then return (v : KoalaBear.Field) else lane

private def extension : Replay Ext5 := do
  let coords ← (Array.range 5).mapM fun _ => lane
  return Ext.ofFn (P := ext5Params) fun j => coords[j.val]!

private def sampleQueryWords (pow : Array UInt8) (bits count : Nat) : Replay (Array Nat) := do
  if (← get).wordsLeft = 0 then flush
  let rawPow := pow.foldr (fun b n => 256*n+b.toNat) 0
  if pow.size != 4 || rawPow ≥ fieldSize then throw "noncanonical grinding witness"
  observe pow
  if (← word) % 2^bits != 0 then throw "query grinding check failed"
  (Array.range count).mapM fun _ => word

private structure Challenges where
  alpha : Ext5
  zeta : Ext5
  alphaPcs : Ext5
  betas : Array Ext5
  indices : Array Nat

/-- Re-run the two bounded oracle draws from the model against executable
Keccak. Check the whole state carried by each reply, in addition to the
coordinates compared to the prover below. The fuel is for this replay. -/
private def checkPrefix (c : Bool) (image cd : Array UInt8) (pv : Array Nat)
    (alpha zeta : Ext5) (first second : Transcript) : Except String Unit := do
  let seed : TraceAlpha.Seed := Vector.ofFn fun i => image[i.val]!.toFin
  let key : AlphaPrefix.Key c :=
    (fun i => Fin.ofNat fieldSize pv[i.val]!, digestAt cd 0)
  let roots : ZetaPrefix.Roots := (digestAt cd 32, digestAt cd 64)
  let draws := TraceZeta.pair seed key 4 4 (fun _ _ => roots)
  let (a,z) := Id.run <| simulateQ
    (fun q => keccak (q.map UInt8.ofFin) : QueryImpl LeafCache.MerkleSpec Id) draws
  for (name,expected,t,reply) in [("alpha",alpha,first,a),("zeta",zeta,second,z)] do
    let some r := reply | throw s!"{name}: bounded sampler exhausted"
    let v := Ext.ofFn (P := ext5Params) fun i => ((r.lanes i).val : KoalaBear.Field)
    unless v = expected && r.digest.toArray = t.buffer && r.remaining = t.wordsLeft do
      throw s!"{name}: model and transcript disagree"
  unless ZetaPrefix.decode (LeafOracle.wire (first.buffer ++ cd.extract 32 96).toList) =
      some (digestAt first.buffer 0,roots) do
    throw "zeta: unexpected digest or commitment order"

private def derive (c : Bool) (cd : Array UInt8) (pv : Array Nat) : Replay Challenges := do
  let seed := seedTable c
  let image := (Array.range (4*seed.rows)).map fun j =>
    (seed.digits >>> (32*(j/4)+8*(3-j%4))).toUInt8
  let profile : VerifierMul.Profile := if c then .consolidate else .transact
  let commits := 96+20*profile.layout.opened
  let terminal := profile.layout.finalAt
  observe (image.extract 0 268)
  observe (cd.extract 0 32)
  for v in pv do observe (le32 (v*2^32 % fieldSize))
  let alpha ← extension
  let first ← get
  observe (cd.extract 32 96)
  let zeta ← extension
  checkPrefix c image cd pv alpha zeta first (← get)
  observe (image.extract 268 632)
  observe (cd.extract 96 commits)
  let alphaPcs ← extension
  observe (image.extract 632 image.size)
  let betas ← (Array.range (directLeaves c).logArities.length).mapM fun r => do
    observe (cd.extract (commits+32*r) (commits+32*(r+1)))
    extension
  observe (cd.extract terminal (terminal+20))
  let draws ← sampleQueryWords (cd.extract (terminal+20) (terminal+24)) 22 17
  let indices := draws.map (· % 2^(directLeaves c).logLde)
  return ⟨alpha,zeta,alphaPcs,betas,indices⟩

private def fieldAt (cd : Array UInt8) (off : Nat) : KoalaBear.Field :=
  let m := (List.range 4).foldl (fun n i => n + cd[off+i]!.toNat * 256^i) 0
  (m : KoalaBear.Field) * 1057030144

private def extAt (cd : Array UInt8) (off : Nat) : Ext5 :=
  Ext.ofFn (P := ext5Params) fun i => fieldAt cd (off+4*i.val)

private def encodeExt (v : Ext5) : Bytes :=
  (List.ofFn fun i : Fin 5 =>
    let m := (Ext.coeff v i).val * 2^32 % fieldSize
    (List.range 4).map fun j => (m >>> (8*j)).toUInt8).flatten

/-- Read the DEEP pairs in randomizer, current trace, next trace, then chunk
order. The current and next traces use the same physical Merkle row. -/
private def reduction (c : Bool) (cd : Array UInt8) (base : Nat) (α ζ : Ext5) (x : KoalaBear.Field) : Ext5 := Id.run do
  let widths := (directLeaves c).inputBytes
  let traceWidth := widths[1]! / 4 - 5
  let trace := base + widths[0]!
  let chunks := trace + widths[1]!
  let mut opened := 96
  let mut weight := (1 : Ext5)
  let mut current := (0 : Ext5)
  let mut next := (0 : Ext5)
  for (off,n,rotated) in [(base,10,false),(trace,traceWidth,false),(trace,traceWidth,true)] ++
      (List.range 8).map (fun i => (chunks+60*i,10,false)) do
    let mut sum := (0 : Ext5)
    for j in [0:n] do
      sum := sum + weight * (extAt cd opened - emb (fieldAt cd (off+4*j)))
      opened := opened+20
      weight := weight*α
    if rotated then next := next+sum else current := current+sum
  let step := ClientFri.generator (QueryDomain.client c).traceLog
  return current/(ζ-emb x) + next/(ζ*step-emb x)

/-- Reinsert the folded value into each serialized coset, preserving the other
bytes and the original salt. Then apply the checked arity-specific FRI fold. -/
private def friLeaves (c : Bool) (cd : Array UInt8) (q : Fin 17) (raw : Fin (2^32))
    (α ζ : Ext5) (betas : Array Ext5) : Except String (Array Bytes) := do
  let layout := directLeaves c
  let base := queryOffset c + queryStride c*q.val
  let x := PowerTables.evaluationPoint c (fun _ => 0) raw
  let mut val := reduction c cd base α ζ x
  let mut idx := raw.val
  let e := (QueryDomain.exponent c raw).val
  let mut logH := layout.logLde
  let mut off := base+layout.inputBytes.sum
  let mut leaves := #[]
  for (la,r) in layout.logArities.zipIdx do
    let arity ← match la with
      | 1 => pure Arity.two | 2 => pure Arity.four | 3 => pure Arity.eight | _ => throw "unsupported arity"
    let ar := 2^la
    let pos := idx%ar
    let actual (j : Fin (2^arity.log)) : Ext5 := if j.val = pos then val else
      extAt cd (off + 20*(if j.val < pos then j.val else j.val-1))
    let endOff := off+20*ar
    let mid := off+20*pos
    leaves := leaves.push ((cd.extract off mid).toList ++ encodeExt val ++ (cd.extract mid endOff).toList)
    logH := logH-la
    let exp := 2^(layout.logLde-logH-la)*(e % 2^logH)
    let inv := (ClientFri.generator (QueryDomain.client c).ldeLog ^ exp)⁻¹
    val := applyRound betas[r]! inv arity actual
    idx := idx/ar
    off := endOff
  let profile : VerifierMul.Profile := if c then .consolidate else .transact
  unless val = extAt cd profile.layout.finalAt do throw s!"FRI terminal differs at query {q.val}"
  return leaves

private def check (c : Bool) (file : System.FilePath) : IO Unit := do
  let obj ← IO.ofExcept (Json.parse (← IO.FS.readFile file))
  let get (name : String) := obj.getObjVal? name
  let profile ← IO.ofExcept ((get "profile").bind Json.getStr?)
  let pv ← IO.ofExcept <| do (← (← get "pv").getArr?).mapM Json.getNat?
  unless profile = "P100T" && pv.size = (if c then 93 else 76) && pv.all (· < fieldSize) do
    throw (IO.userError s!"{file}: unexpected client profile")
  let cd ← IO.ofExcept (((get "calldata").bind Json.getStr?).bind decodeHex)
  let raw ← IO.ofExcept <| do (← (← get "indices").getArr?).mapM Json.getNat?
  unless raw.size = 17 && raw.all (· < 2^(directLeaves c).logLde) do
    throw (IO.userError s!"{file}: expected seventeen in-range indices")
  let start := siblingOffset c
  unless start ≤ cd.size && (cd.size-start)%32 = 0 do throw (IO.userError "truncated sibling stream")
  let tr ← IO.ofExcept ((derive c cd pv).run' ⟨#[],0⟩)
  unless tr.indices = raw do throw (IO.userError s!"{file}: Fiat–Shamir indices differ")
  let words : Draws := fun q => Fin.ofNat _ tr.indices[q.val]!
  let stream := (Array.range ((cd.size-start)/32)).map fun i => digestAt cd (start+32*i)
  let roots : Row 3 := fun j => digestAt cd (if j.val = 0 then 64 else 32*(j.val-1))
  let sizes := (directLeaves c).inputBytes
  let bytes : LeafBytes 3 := fun q j =>
    let off := queryOffset c + queryStride c*q.val + (sizes.take j.val).sum
    (cd.extract off (off+sizes[j.val]!)).toList
  for (name,value) in [("alpha",tr.alpha),("zeta",tr.zeta),("alphaPcs",tr.alphaPcs)] ++
      tr.betas.toList.zipIdx.map (fun (beta,r) => (s!"beta{r}",beta)) do
    unless value = (← IO.ofExcept (challenge obj name)) do
      throw (IO.userError s!"{file}: Fiat–Shamir {name} differs")
  let profileId : VerifierMul.Profile := if c then .consolidate else .transact
  -- The eight quotient chunks are the last 8·10 opened values: `OPEN_CHUNKS = NUM_OPENED - 80`.
  -- SealVerifierMul checks both constants against the generated verifier sources.
  let firstChunk := profileId.layout.opened - 80
  let chunkWords (i : Fin 8) (k : Fin 5) := extAt cd (96+20*(firstChunk+10*i.val+k.val))
  let quotient := QuotientVerifier.fromChunks c tr.zeta chunkWords
  let zh := tr.zeta^(QueryDomain.client c).rows-1
  unless zh ≠ 0 && quotient = (← IO.ofExcept (challenge obj "quotient")) &&
      zh*quotient = (← IO.ofExcept (challenge obj "folded")) do
    throw (IO.userError s!"{file}: recomposed quotient or folded AIR value differs")
  let leaves ← IO.ofExcept ((List.finRange 17).mapM fun q => friLeaves c cd q (words q) tr.alphaPcs tr.zeta tr.betas)
  let commits := 96 + 20*profileId.layout.opened
  let bundle : Bundle c := {
    inputBytes := bytes
    inputRoots := roots
    friBytes := fun tree q _ => (leaves[q.val]!)[tree.val-3]!
    friRoots := fun tree _ => digestAt cd (commits+32*(tree.val-3))
  }
  let some () := verifyBundle c words keccak bundle stream
    | throw (IO.userError s!"{file}: compressed Merkle verification failed")
  IO.println s!"{file.fileName.getD ""}: verified quotient, {3+tr.betas.size} roots, 17 Fiat–Shamir queries and {stream.size} sibling digests"

/-- Replay the circuit K statement encoding on the sixteen-slot Rust release fixture. -/
private def checkBatch (file : System.FilePath) : IO (Json × Array Nat) := do
  let obj ← IO.ofExcept (Json.parse (← IO.FS.readFile file))
  let get := obj.getObjVal?
  let raw ← IO.ofExcept (get "slotValues" >>= Json.getArr?)
  unless raw.size = 16 do throw (IO.userError s!"{file}: expected sixteen slots")
  let rows ← raw.mapM fun row => do
    let xs ← IO.ofExcept (row.getArr? >>= (·.mapM Json.getNat?))
    unless xs.size = 76 do throw (IO.userError s!"{file}: invalid public input width")
    xs.mapM fun x => do
      if h : x < fieldSize then pure (⟨x,h⟩ : BatchStatement.Value)
      else throw (IO.userError s!"{file}: noncanonical input")
  let data := BatchStatement.encode (n := 16) fun i j => (rows[i.val]!)[j.val]!
  let digest := VCVio.Algorithms.Keccak.keccak256 ⟨(data.map (fun x => x.val.toUInt8)).toArray⟩
  let recordedDigest ← IO.ofExcept (get "digest" >>= Json.getStr? >>= decodeHex)
  unless recordedDigest == digest.data do throw (IO.userError s!"{file}: statement digest mismatch")
  let circuitDigest := KAbsorb.referenceHash KAbsorb.keccakPermutation data
  unless (Array.ofFn fun i => (circuitDigest i).val.toUInt8) == digest.data do
    throw (IO.userError s!"{file}: K absorption digest mismatch")
  let limbs := BatchStatement.limbs circuitDigest
  let expectedLimbs ← IO.ofExcept (get "digestLimbs" >>= Json.getArr? >>= (·.mapM Json.getNat?))
  unless (Array.ofFn limbs) == expectedLimbs do throw (IO.userError s!"{file}: root limb mismatch")
  let packed := data ++ List.replicate 16 (255 : CalldataField.Byte)
  for slot in List.finRange 16 do
    for group in List.finRange 19 do
      for i in List.finRange 4 do
        let lane := PackedSettlementDecode.column group i
        let w := PackedSettlementDecode.read packed slot group i
        unless w.toNat < fieldSize do
          throw (IO.userError s!"{file}: packed decoder rejected a fixture word")
        let decoded := YulWord.mulmod w 1057030144 2130706433
        unless decoded.toNat == ((rows[slot.val]!)[lane.val]!).val do
          throw (IO.userError s!"{file}: packed slot decoder disagrees with the Rust statement")
  IO.println s!"{file.fileName.getD ""}: verified 1216 statement words, packed decoding and 16 root limbs"
  return (obj, Array.ofFn limbs)

/-- The first runtime data shard contains the three domain separators after its STOP byte.
Read their offsets and lengths from the same release key used by the generated verifier. -/
private def rootDomainSeeds : Except String (Array UInt8 × Array UInt8 × Array UInt8) := do
  let constants := include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Constants.sol"
  let source := include_str "../../../seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Data.sol"
  let [_, shard] := source.splitOn "contract RootTransact16P100Data0 {" | throw "missing root data shard 0"
  let literal :: _ := (shard.splitOn "contract RootTransact16P100Data1 {") | throw "missing data shard"
  let [_, data] := literal.splitOn "bytes memory d = hex\"" | throw "missing root runtime literal"
  let [hex, _] := data.splitOn "\";" | throw "unterminated root runtime literal"
  unless hex.startsWith "00" do throw "missing root data STOP byte"
  let parameter (name : String) : Except String Nat := do
    let [_, rest] := constants.splitOn ("uint256 constant " ++ name ++ " = ") | throw s!"missing {name}"
    let some n := (rest.takeWhile (· != ';')).toString.toNat? | throw s!"invalid {name}"
    return n
  let seed (name : String) : Except String (Array UInt8) := do
    let offset ← parameter name
    let size ← parameter (name ++ "_LEN")
    unless size > 0 && 2*(1+offset+size) ≤ hex.length do throw s!"invalid range for {name}"
    decodeHex ("0x" ++ ((hex.drop (2*(1+offset))).take (2*size)).toString)
  return (← seed "D_SEED_B", ← seed "D_SEED_P", ← seed "D_SEED_F")

private def deriveRoot (cd prep : Array UInt8) (pv : Array Nat) :
    Replay (Ext5 × Ext5 × Challenges × RootQueryRows.Draws) := do
  let (seedB, seedP, seedF) ← liftM rootDomainSeeds
  let layout := Profile.root16.layout
  let opened := layout.start + 20*layout.terminals
  let commits := opened + 20*layout.opened
  observe seedB
  observe (cd.extract 0 32)
  for v in pv do observe (le32 (v*2^32 % fieldSize))
  observe prep
  let lookupAlpha ← extension
  let lookupBeta ← extension
  observe (cd.extract 32 64)
  observe (cd.extract layout.start opened)
  let alpha ← extension
  observe (cd.extract 64 96)
  let zeta ← extension
  observe seedP
  observe (cd.extract opened commits)
  let alphaPcs ← extension
  observe seedF
  let betas ← (Array.range rootLogArities.length).mapM fun r => do
    observe (cd.extract (commits+32*r) (commits+32*(r+1)))
    extension
  let pow := layout.finalAt + 20*layout.finalCount
  observe (cd.extract layout.finalAt pow)
  let words ← sampleQueryWords (cd.extract pow (pow+4)) rootPowBits rootQueries
  unless words.size == rootQueries && words.all (· < 2^32) do
    throw "invalid root transcript draw count or width"
  let draws : RootQueryRows.Draws := fun q => Fin.ofNat _ words[q.val]!
  let indices := words.map (· % 2^24)
  return (lookupAlpha, lookupBeta, ⟨alpha,zeta,alphaPcs,betas,indices⟩, draws)

private def readRootClaim (fri : Bool) (file : System.FilePath) :
    IO (RootSplit.Head fri × List Digest) := do
  let bytes := (← IO.FS.readBinFile file).data
  let headEnd := RootSplit.headWords fri * 32
  unless headEnd ≤ bytes.size && bytes.size % 32 == 0 do
    throw (IO.userError s!"{file}: invalid path claim length")
  let head := Vector.ofFn fun i : Fin (RootSplit.headWords fri) => digestAt bytes (32*i.val)
  let siblings := List.ofFn fun i : Fin ((bytes.size-headEnd)/32) =>
    digestAt bytes (headEnd+32*i.val)
  return (head, siblings)

/-- Replace every saved query word with an out-of-range value so the
stage-6 byte comparison cannot succeed by reusing the prover's data. -/
private def clearQueries {fri : Bool} (head : RootSplit.Head fri) : RootSplit.Head fri :=
  Vector.ofFn fun i =>
    if RootSplit.rootCount fri ≤ i.val ∧ i.val < RootSplit.rootCount fri + rootQueries then
      Vector.replicate 32 0xff
    else head[i.val]

/-- Replay both authenticated 16-slot path segments and their concatenation
using the current key's immutable preprocessed root. -/
private def checkRootPaths (dir : System.FilePath) (obj : Json) (limbs : Array Nat) : IO Unit := do
  let (inputs, si) ← readRootClaim false (dir / "root.inputs")
  let (fri, sf) ← readRootClaim true (dir / "root.fri")
  let prefixBytes := (← IO.FS.readBinFile (dir / "root.prefix")).data
  let some prepHex := root16PreprocessedHex
    | throw (IO.userError "could not read the 16-slot key preprocessed root")
  let prep ← IO.ofExcept (decodeHex prepHex)
  unless prep.size = 32 && prefixBytes.size = rootSiblingOffset do
    throw (IO.userError "incorrect 16-slot key root or prefix size")
  for i in List.finRange 3 do
    unless RootSplit.root inputs i == digestAt prefixBytes (32*i.val) do
      throw (IO.userError "split input roots disagree with the prefix")
  let layout := Profile.root16.layout
  let friOffset := layout.start + 20*(layout.terminals+layout.opened)
  for r in List.finRange 8 do
    unless RootSplit.root fri r == digestAt prefixBytes (friOffset+32*r.val) do
      throw (IO.userError "split FRI roots disagree with the prefix")
  let some inputIndices := RootSplit.indices inputs
    | throw (IO.userError "invalid input query words")
  let some friIndices := RootSplit.indices fri
    | throw (IO.userError "invalid FRI query words")
  let (lookupAlpha, lookupBeta, tr, draws) ← IO.ofExcept
    ((deriveRoot prefixBytes prep limbs).run' ⟨#[],0⟩)
  -- Rebuild both byte intervals from the raw Keccak words, independently of
  -- the path checker's decoder and the prover's saved indices.
  let cleared : RootSplit.Heads := ⟨clearQueries inputs, clearQueries fri⟩
  let rebuilt := RootClaimIndices.emit draws cleared
  unless rebuilt.input == inputs && rebuilt.fri == fri do
    throw (IO.userError "16-slot stage-6 query bytes differ from the path claim heads")
  unless RootDuplicateRows.allDups (RootClaimIndices.masked draws) cleared do
    throw (IO.userError "16-slot duplicate query digests differ")
  for (name,value) in [("lookupAlpha",lookupAlpha),("lookupBeta",lookupBeta),
      ("alpha",tr.alpha),("zeta",tr.zeta),("alphaPcs",tr.alphaPcs)] do
    unless value = (← IO.ofExcept (challenge obj name)) do
      throw (IO.userError s!"16-slot Fiat–Shamir {name} differs")
  let betas ← IO.ofExcept ((obj.getObjVal? "betas" >>= Json.getArr?) >>= (·.mapM (challengeValue "FRI beta")))
  unless tr.betas == betas do throw (IO.userError "16-slot FRI challenges differ")
  let rust ← IO.ofExcept ((obj.getObjVal? "indices" >>= Json.getArr?) >>= (·.mapM Json.getNat?))
  unless tr.indices == rust do throw (IO.userError "16-slot Fiat–Shamir indices differ from the prover")
  unless tr.indices == Array.ofFn (fun q => (inputIndices q).val) do
    throw (IO.userError "16-slot input claim differs from the transcript queries")
  unless tr.indices == Array.ofFn (fun q => (friIndices q).val) do
    throw (IO.userError "16-slot FRI claim differs from the transcript queries")
  IO.println s!"16-slot transcript: verified lookup, quotient, DEEP and {tr.betas.size} FRI challenges, grinding and {tr.indices.size} queries in both claim heads"
  let prepRoot := digestAt prep 0
  let some [] := RootSplit.checkPath keccak prepRoot false inputs si
    | throw (IO.userError "split input path verification failed")
  let some [] := RootSplit.checkPath keccak prepRoot true fri sf
    | throw (IO.userError "split FRI path verification failed")
  let some [] := RootSplit.inline keccak prepRoot ⟨inputs, fri⟩ (si ++ sf)
    | throw (IO.userError "inline path replay failed")
  IO.println s!"16-slot paths: verified {si.length} input and {sf.length} FRI sibling digests in both routes"

def main (args : List String) : IO Unit := do
  let [dir] := args | throw (IO.userError "expected the proof fixture directory")
  for (c,name) in [(false,"transact-transfer"),(false,"transact-withdraw"),
      (true,"consolidate-three"),(true,"consolidate-eight")] do
    check c (System.FilePath.mk dir / (name++"-p100t.json"))
  let (obj, limbs) ← checkBatch (System.FilePath.mk dir / "batch" / "batch.json")
  checkRootPaths (System.FilePath.mk dir / "batch" / "paths") obj limbs
