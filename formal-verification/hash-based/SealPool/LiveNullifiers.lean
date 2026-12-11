import SealPool.Proved

/-!
# Live notes retain unmarked nullifiers

A mark comes from an input to an accepted proof. Matching a live note's two hash blocks
forces that input to be enabled and to consume the same index, even when other leaves have
the same commitment. This argument does not require reconstructing the input's Merkle path.
-/

namespace SealPool

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D] {dep : Deployment D} {t : Nat} {s : State D}

/-- Both transaction and consolidation witnesses account for every marked nullifier,
including the nullifiers of disabled inputs. -/
private theorem marked_input (hr : Reachable dep t s) (he : Extracted dep s)
    {nf : D} (h : s.nullifierSpent nf = true) :
    ∃ (i : Input D) (scope asset : Nat), nf = i.nf dep.H scope asset ∧
      ¬ (i.dummy = true ∧ i.pending = true) ∧
      (i.dummy = false → i.index ∈ consumed s) ∧
      ∀ b, i.Blocks dep.H scope asset b → Observed dep s b := by
  obtain ⟨p, hp, hn⟩ := List.mem_flatMap.mp (((nfInv_reachable hr).2 nf).mp h)
  have ex := he p hp
  cases p with
  | tx st w time =>
    change RTransact dep.H st w at ex
    change nf ∈ st.nf at hn
    obtain ⟨_, _, valid, eqn, _⟩ := ex
    rw [eqn] at hn
    obtain ⟨i, hi, rfl⟩ := List.mem_map.mp hn
    refine ⟨i, st.scope, w.asset, rfl, (valid i hi).1, ?_, ?_⟩
    · intro hd
      refine List.mem_map.mpr ⟨⟨i.index, i.sk, st.refund, time⟩,
        List.mem_flatMap.mpr ⟨.tx st w time, hp, ?_⟩, rfl⟩
      exact List.mem_map.mpr ⟨i, List.mem_filter.mpr ⟨hi, by simp [hd]⟩, rfl⟩
    · exact fun _ hb => Or.inl ⟨.tx st w time, hp, Or.inl ⟨i, hi, hb⟩⟩
  | cons st w time =>
    change RConsolidate dep.H st w at ex
    change nf ∈ st.nf at hn
    obtain ⟨_, valid, eqn, _⟩ := ex
    rw [eqn] at hn
    obtain ⟨i, hi, rfl⟩ := List.mem_map.mp hn
    refine ⟨i, st.scope, w.asset, rfl, (valid i hi).2.2.1, ?_, ?_⟩
    · intro hd
      refine List.mem_map.mpr ⟨⟨i.index, i.sk, false, time⟩,
        List.mem_flatMap.mpr ⟨.cons st w time, hp, ?_⟩, rfl⟩
      exact List.mem_map.mpr ⟨i, List.mem_filter.mpr ⟨hi, by simp [hd]⟩, rfl⟩
    · exact fun _ hb => Or.inl ⟨.cons st w time, hp, Or.inl ⟨i, hi, hb⟩⟩

/-- Compare the two compress blocks first, then their tagged key blocks. A dummy input
cannot use an ordinary key, and the relation forbids a pending dummy. -/
private theorem live_unmarked (hr : Reachable dep t s) (he : Extracted dep s)
    {k : Nat} (live : k ∉ consumed s) (cm : D) (key : Block D)
    (shape : (∃ sk, key = .nk sk k dep.scope) ∨ (∃ pre, key = .nkPend pre k dep.scope))
    (hc : CollisionFreeOn dep.H (fun b => Observed dep s b ∨ b = key ∨
        b = .node cm (dep.H.out key))) :
    s.nullifierSpent (compress dep.H cm (dep.H.out key)) = false := by
  cases h : s.nullifierSpent (compress dep.H cm (dep.H.out key)) with
  | false => rfl
  | true =>
    obtain ⟨i, scope, asset, hnf, valid, spent, observed⟩ := marked_input hr he h
    have nodes := hc (.node cm (dep.H.out key))
      (.node (i.X dep.H asset) (dep.H.out (i.nkBlock dep.H scope)))
      (Or.inr (Or.inr rfl)) (Or.inl (observed _ (by simp [Input.Blocks]))) rfl hnf
    have tags : key.tagged = (i.nkBlock dep.H scope).tagged := by
      unfold Input.nkBlock
      rcases shape with ⟨_, rfl⟩ | ⟨_, rfl⟩ <;> split <;> first | rfl | split <;> rfl
    have keys := hc key (i.nkBlock dep.H scope)
      (Or.inr (Or.inl rfl)) (Or.inl (observed _ (by simp [Input.Blocks])))
      tags (Block.node.inj nodes).2
    have enabled : i.dummy = false ∧ i.index = k := by
      rcases shape with ⟨_, rfl⟩ | ⟨_, rfl⟩ <;>
        cases hp : i.pending <;> cases hd : i.dummy <;>
        simp [Input.nkBlock, hp, hd] at valid keys ⊢ <;> exact keys.2.1.symm
    exact False.elim (live (enabled.2 ▸ spent enabled.1))

/-- **Goal 5.** An unconsumed ordinary note's nullifier is available to its holder. -/
theorem exitUnspent (dep : Deployment D) : Goal_exitUnspent dep := by
  intro t s hr he _ k n sk _ _ live _ hc
  exact live_unmarked hr he live _ (.nk sk k dep.scope) (.inl ⟨sk, rfl⟩) hc

/-- **Goal 1 (Q10).** Claiming or refunding another leaf cannot mark this payment. -/
theorem refundPerPayment (dep : Deployment D) : Goal_refundPerPayment dep := by
  intro t s hr he _ k n _ _ _ _ live _ hc
  exact live_unmarked hr he live _ (.nkPend n.pre k dep.scope) (.inr ⟨n.pre, rfl⟩) hc

end SealPool
