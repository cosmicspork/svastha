<script lang="ts">
  import VitalsForm from '../components/log/VitalsForm.svelte'
  import SymptomForm from '../components/log/SymptomForm.svelte'
  import MedForm from '../components/log/MedForm.svelte'
  import FoodForm from '../components/log/FoodForm.svelte'
  import ExerciseForm from '../components/log/ExerciseForm.svelte'
  import NoteForm from '../components/log/NoteForm.svelte'
  import MindfulnessForm from '../components/log/MindfulnessForm.svelte'
  import PaperRecordForm from '../components/log/PaperRecordForm.svelte'
  import CycleForm from '../components/log/CycleForm.svelte'
  import VisitForm from '../components/log/VisitForm.svelte'
  import ResultForm from '../components/log/ResultForm.svelte'
  import WorkForm from '../components/log/WorkForm.svelte'
  import { navigate } from '../lib/router.svelte'
  import { addsTo, kindsFor, setLogTarget, targetFor } from '../lib/log-target'
  import type { Share } from '../lib/shared'

  // On your own record, or for someone else's with `share`. One
  // form per mount: PersonLog keys this on whose record and what kind.
  let { kind, share }: { kind: string; share?: Share } = $props()

  // svelte-ignore state_referenced_locally
  const refused = share && !kindsFor(share).some((k) => k.kind === kind)
  // svelte-ignore state_referenced_locally
  if (share && !refused) setLogTarget(targetFor(share))
</script>

{#if refused}
  <h1>Not something you can {addsTo(share) === 'log' ? 'log' : 'suggest'}</h1>
  <p class="muted" data-testid="log-refused">
    {share?.label || 'This person'} does not take {addsTo(share) === 'log' ? 'entries' : 'suggestions'} of this kind from you.
  </p>
  <button type="button" onclick={() => navigate(`#/person/${share?.ownerEd}`)}>Back to their record</button>
{:else if kind === 'vitals'}
  <VitalsForm />
{:else if kind === 'symptom'}
  <SymptomForm />
{:else if kind === 'med'}
  <MedForm />
{:else if kind === 'food'}
  <FoodForm />
{:else if kind === 'exercise'}
  <ExerciseForm />
{:else if kind === 'note'}
  <NoteForm />
{:else if kind === 'mind'}
  <MindfulnessForm />
{:else if kind === 'paper'}
  <PaperRecordForm />
{:else if kind === 'cycle'}
  <CycleForm />
{:else if kind === 'visit'}
  <VisitForm />
{:else if kind === 'result'}
  <ResultForm />
{:else if kind === 'work'}
  <WorkForm />
{:else}
  <p class="muted" data-testid="log-unknown">Nothing to log under “{kind}”.</p>
{/if}
