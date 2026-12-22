/**
 * Admin → the contract form.
 *
 * One page per contract: `ContractForm` is the body of
 *   - a draft's own page (ContractDetailPage, which owns the header, the
 *     save bar and Send) — scalars, block on/off, within-section order,
 *     attachments and signers;
 *   - /admin/clients/contracts/new (ContractEditorPage below) — a fresh
 *     draft after picking a customer (the server seeds inclusions from
 *     active system blocks or the chosen template).
 *
 * Sent contracts can't be edited (locked at the service layer); their page
 * is read-only, and the admin cancels + creates a fresh one for amendments.
 */
import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { displayContractBlockName } from '../../../utils/contractBlockLabel';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { Button, Card, Input, Loading, LocalizedDateInput, TimeField } from '../../../components/common';
import { DocumentHeader } from '../../../components/admin/DocumentHeader';
import { SettingsSaveBar } from '../../../components/admin/SettingsSaveBar';
import { useLeaveGuard } from '../../../contexts/UnsavedChangesContext';
import {
  contractsService,
  type ContractBlockSection,
  CONTRACT_SECTIONS,
} from '../../../services/contracts.service';
import { CustomerPicker } from '../../../components/admin/CustomerPicker';
import { ProjectSelect } from '../../../components/admin/ProjectSelect';
import { customerAdminService } from '../../../services/customerAdmin.service';
import { describeSaveError, newIdempotencyKey, type SaveErrorView } from './contractSaveError';
import { contractTemplatesService } from '../../../services/contractTemplates.service';
import { AttachmentListEditor, type AttachmentRow } from '../../../components/admin/AttachmentListEditor';
import { SignersEditorCard } from './SignersEditorCard';
import { todayIsoDate } from '../../../utils/localDate';
import { useProjectPrefill } from '../projects/useProjectPrefill';

const CRM_DISCLAIMER_URL = 'https://docs.picpeak.app/features/crm/disclaimers';

interface BlockRow {
  blockId: number;
  slug?: string;
  section: ContractBlockSection;
  name: string;
  description: string | null;
  isSystem: boolean;
  included: boolean;
  position: number;
}

/** What the page can ask of the form. */
export interface ContractFormHandle {
  /** Writes the draft; resolves to its id, or null when it did not save (the form shows why). */
  save: () => Promise<number | null>;
  /** Puts the fields back to the saved draft. */
  discard: () => void;
}

export interface ContractFormState {
  dirty: boolean;
  busy: boolean;
  /** A new contract needs a customer before it can be created. */
  valid: boolean;
}

interface ContractFormProps {
  /** The draft to edit; omitted on /contracts/new. */
  contractId?: number;
  onStateChange?: (state: ContractFormState) => void;
  /** A new draft was created (the page opens it). */
  onCreated?: (id: number) => void;
}

export const ContractForm = forwardRef<ContractFormHandle, ContractFormProps>(({ contractId, onStateChange, onCreated }, ref) => {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const isEdit = Boolean(contractId);
  const numericId = contractId ?? null;

  const [customerAccountId, setCustomerAccountId] = useState<number | null>(null);
  // Customer label + passive flag mirror the QuoteEditorPage chip so
  // the admin sees the real name (company / first+last / display name)
  // and a "Passive — admin only" badge when the customer has no
  // portal access. Without these the chip would just say "#3".
  const [customerLabel, setCustomerLabel] = useState('');
  const [customerIsPassive, setCustomerIsPassive] = useState(false);
  // Customer search state moved into <CustomerPicker> (C.5).
  const [title, setTitle] = useState('');
  // Event snapshot fields. Mirror the quote editor so the same
  // "Wedding Doe / Müller" label flows quote → contract → invoice.
  // Standalone contracts (no source quote) set these directly here.
  const [eventName, setEventName] = useState('');
  const [eventDate, setEventDate] = useState('');
  const [eventTimeStart, setEventTimeStart] = useState('');
  const [eventTimeEnd, setEventTimeEnd] = useState('');
  const [introText, setIntroText] = useState('');
  const [outroText, setOutroText] = useState('');
  const [language, setLanguage] = useState('de');
  const [issueDate, setIssueDate] = useState(todayIsoDate);
  const [validUntil, setValidUntil] = useState('');
  const [projectId, setProjectId] = useState<number | null>(null);
  const [blocks, setBlocks] = useState<BlockRow[]>([]);
  // Contract templates (#1445): a new contract starts from a published
  // template (the default one preselected) or, with "none", from the blocks
  // picked below. `null` until the template list has loaded.
  const [templateChoice, setTemplateChoice] = useState<number | 'none' | null>(null);
  // Optimistic lock for edits: the version this page loaded.
  const [lockVersion, setLockVersion] = useState<number | null>(null);
  // Attachments (#1445), in delivery order. Edits only: a new contract gets
  // its template version's attachments.
  const [attachments, setAttachments] = useState<AttachmentRow[]>([]);

  // Why the last save failed, shown inline instead of a toast that vanished
  // before the admin could read which field was wrong or whether a draft now
  // existed (issue 1447).
  const [saveError, setSaveError] = useState<SaveErrorView | null>(null);
  // Another admin saved this contract since it was loaded (409 CONTRACT_CONFLICT).
  // Nothing on the form is dropped: the admin keeps theirs or takes the other one.
  const [conflict, setConflict] = useState(false);
  const [resolving, setResolving] = useState(false);
  // The contract the form was filled from. A refetch (window focus, a save
  // elsewhere on the page) must not overwrite what is being edited.
  const hydratedFor = useRef<number | null>(null);
  const hydratedLock = useRef<number | null>(null);
  const baseline = useRef<string | null>(null);
  // The hydration whose render the baseline is taken from (see hydrate).
  const captureBaseline = useRef<number | null>(null);
  const hydrationCount = useRef(0);
  const [hydrations, setHydrations] = useState(0);
  const formSnapshotRef = useRef<string>('');
  const summaryRef = useRef<HTMLDivElement>(null);
  // One key per attempt to create this draft, kept across retries until a
  // create succeeds. When a response is lost after the server committed, the
  // retry carries the same key and gets the existing draft back instead of a
  // second one.
  const idempotencyKeyRef = useRef<string>(newIdempotencyKey());
  // Set once a retry turned out to be a replay: that draft exists, so further
  // saves from this page update it instead of creating one.
  const replayedDraftIdRef = useRef<number | null>(null);
  // isPending only flips on the next render, so two clicks in the same tick
  // would both get past the disabled button and send two requests.
  const submittingRef = useRef(false);
  // Counts create attempts. A save records the draft it found only while it
  // is still the current attempt.
  const attemptRef = useRef(0);
  // Set when a save failed without proof that nothing was written (no
  // response, or a 5xx). A later refusal does not undo that: the earlier
  // request may still have committed.
  const outcomeUncertainRef = useRef(false);
  // A draft an earlier attempt may have stored belongs to the customer picked
  // then. Picking another customer starts a new attempt, so a retry can never
  // replay that draft and write this customer's contract into it.
  useEffect(() => {
    if (isEdit) return;
    attemptRef.current += 1;
    idempotencyKeyRef.current = newIdempotencyKey();
    replayedDraftIdRef.current = null;
    outcomeUncertainRef.current = false;
  }, [customerAccountId, isEdit]);

  // Prefill the customer when opened as "new contract for this customer"
  // (?customerAccountId=42), e.g. from the Messages view. New contracts only;
  // mirrors QuoteEditorPage / BillEditorPage.
  useEffect(() => {
    if (isEdit || customerAccountId) return;
    const raw = searchParams.get('customerAccountId');
    const cid = raw ? parseInt(raw, 10) : NaN;
    if (!Number.isFinite(cid) || cid <= 0) return;
    let cancelled = false;
    (async () => {
      try {
        const c = await customerAdminService.get(cid);
        if (cancelled) return;
        setCustomerAccountId(c.id);
        setCustomerLabel(c.companyName || c.displayName || [c.firstName, c.lastName].filter(Boolean).join(' ') || c.email);
        setCustomerIsPassive(Boolean(c.isPassive));
        if (c.preferredLanguage) setLanguage(c.preferredLanguage);
      } catch { /* ignore — admin can still pick manually */ }
    })();
    return () => { cancelled = true; };
  }, [isEdit, searchParams, customerAccountId]);

  // Opened from a project (`?projectId=`): the contract joins the project and
  // starts from its name and date. The customer comes through the effect above.
  // The link itself is taken from the URL at once (see QuoteEditorPage).
  const prefillProjectId = useProjectPrefill((project) => {
    setEventName((prev) => prev || project.name);
    setEventDate((prev) => prev || project.eventDate || '');
  }, { enabled: !isEdit, onError: (failedId) => setProjectId((prev) => (prev === failedId ? null : prev)) });
  useEffect(() => {
    if (prefillProjectId) setProjectId((prev) => prev ?? prefillProjectId);
  }, [prefillProjectId]);

  // Load existing contract on edit.
  const { data: existing, isLoading: existingLoading } = useQuery({
    queryKey: ['contract', numericId],
    queryFn: () => contractsService.get(numericId as number),
    enabled: isEdit && numericId !== null,
  });

  // For new contracts, fetch every active block in the library so the
  // admin can opt-IN to non-system blocks (system blocks are pre-toggled
  // on by the server on create). We still show them all here for parity
  // with the edit flow.
  // With the customer: a UK business's business customer gets no consumer
  // cancellation clause (the server drops it on create; issue 2439).
  const { data: blockLibrary } = useQuery({
    queryKey: ['contracts', 'blocks-library', 'new-contract', customerAccountId],
    queryFn: () => contractsService.listBlocks({
      includeInactive: false, forNewContract: true, customerAccountId: customerAccountId || undefined,
    }),
  });

  const { data: templateList, isError: templatesFailed } = useQuery({
    queryKey: ['contract-templates'],
    queryFn: () => contractTemplatesService.list(),
    enabled: !isEdit,
  });
  const usableTemplates = useMemo(
    () => (templateList?.templates || []).filter((tpl) => tpl.status !== 'archived' && tpl.currentVersionId),
    [templateList],
  );
  useEffect(() => {
    if (isEdit || templateChoice !== null) return;
    // Without the list (it failed to load) the block picker below still works.
    if (templatesFailed) {
      setTemplateChoice('none');
      return;
    }
    if (!templateList) return;
    const preferred = usableTemplates.find((tpl) => tpl.isDefault) || usableTemplates[0];
    setTemplateChoice(preferred ? preferred.id : 'none');
  }, [isEdit, templateChoice, templateList, templatesFailed, usableTemplates]);
  const chosenTemplate = typeof templateChoice === 'number'
    ? usableTemplates.find((tpl) => tpl.id === templateChoice) || null
    : null;

  // Customer search moved into <CustomerPicker> (C.5).

  // Hydrate state from server when the existing contract loads — once, or
  // again when the admin takes the other version after a conflict.
  const hydrate = (c: NonNullable<typeof existing>['contract']) => {
    hydratedFor.current = c.id;
    hydratedLock.current = c.lockVersion ?? null;
    // The form as filled from the server, captured once the state settles:
    // "unchanged since loading" is what lets a newer server copy replace it.
    // Keyed to this hydration's count, which commits in the same render as
    // the fields below: an effect that runs before that render (on a mount
    // with the contract already cached) must not take the empty form.
    hydrationCount.current += 1;
    captureBaseline.current = hydrationCount.current;
    setHydrations(hydrationCount.current);
    setCustomerAccountId(c.customerAccountId);
    setCustomerLabel(
      c.customer.companyName
      || [c.customer.firstName, c.customer.lastName].filter(Boolean).join(' ')
      || c.customer.displayName
      || c.customer.email
      || `#${c.customerAccountId}`,
    );
    // Backend transformContract doesn't currently surface isPassive
    // for contracts. Default to false; the chip just won't show the
    // badge in that case. (Quote/Bill detail compute this via the
    // customer.password_hash join — wire later if needed.)
    setCustomerIsPassive(false);
    setTitle(c.title || '');
    setEventName(c.eventName || '');
    setEventDate(c.eventDate || '');
    setEventTimeStart(c.eventTimeStart || '');
    setEventTimeEnd(c.eventTimeEnd || '');
    setIntroText(c.introText || '');
    setOutroText(c.outroText || '');
    setLanguage(c.language || 'de');
    setIssueDate(c.issueDate);
    setValidUntil(c.validUntil || '');
    setProjectId(c.projectId ?? null);
    setLockVersion(c.lockVersion ?? null);
    setAttachments((c.attachments || []).map((a) => ({
      attachmentId: a.attachmentId, delivery: a.delivery, name: a.name, pages: a.pages, bytes: a.bytes, isActive: a.isActive,
    })));
    setBlocks((c.inclusions || []).map((inc) => ({
      blockId: inc.blockId,
      slug: inc.block?.slug,
      section: inc.section,
      name: inc.block?.name || `Block ${inc.blockId}`,
      description: inc.block?.description ?? null,
      isSystem: inc.block?.isSystem === true,
      included: inc.included,
      position: inc.position,
    })));
  };
  useEffect(() => {
    if (!existing) return;
    if (hydratedFor.current !== existing.contract.id) {
      hydrate(existing.contract);
      return;
    }
    // A newer server copy (saved elsewhere) replaces a form nobody has
    // touched, so a stale cache can't lead into a conflict of its own making.
    const serverLock = existing.contract.lockVersion ?? 0;
    const untouched = baseline.current !== null && baseline.current === formSnapshotRef.current;
    if (serverLock > (hydratedLock.current ?? 0) && untouched && !conflict) hydrate(existing.contract);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existing]);

  // When creating new (no existing contract loaded yet), seed blocks
  // state from the library once it arrives so the admin can preview
  // the inclusion list before saving. The server will replace these
  // positions deterministically on create, but the UI shape matches.
  // When the customer changes, the list follows the library for that
  // customer: blocks it no longer offers go, blocks it now offers come in
  // (system blocks ticked), and the rest keep what the admin set.
  useEffect(() => {
    if (isEdit || !blockLibrary) return;
    const toRow = (b: (typeof blockLibrary.blocks)[number]): BlockRow => ({
      blockId: b.id,
      slug: b.slug,
      section: b.section,
      name: b.name,
      description: b.description,
      isSystem: b.isSystem,
      included: b.isSystem,                 // system blocks toggled on by default
      position: b.displayOrder,
    });
    setBlocks((cur) => {
      if (cur.length === 0) return blockLibrary.blocks.map(toRow);
      const offered = new Set(blockLibrary.blocks.map((b) => b.id));
      const kept = cur.filter((row) => offered.has(row.blockId));
      const have = new Set(kept.map((row) => row.blockId));
      const added = blockLibrary.blocks.filter((b) => !have.has(b.id)).map(toRow);
      return added.length === 0 && kept.length === cur.length ? cur : [...kept, ...added];
    });
  }, [blockLibrary, isEdit]);

  // An edit answers the error the admin is looking at, so the summary goes
  // away rather than pointing at a field that has since changed. Compared by
  // value against the form as it was when the error appeared: state that is
  // re-set to the same content in the background (the block library seeding
  // `blocks` after a load) must not wipe the summary before anyone read it.
  const formSnapshot = JSON.stringify([customerAccountId, title, eventName, eventDate, eventTimeStart,
    eventTimeEnd, introText, outroText, language, issueDate, validUntil, projectId, blocks, attachments]);
  formSnapshotRef.current = formSnapshot;
  // The form as the last hydration left it (see hydrate).
  useEffect(() => {
    if (captureBaseline.current === null || captureBaseline.current !== hydrations) return;
    captureBaseline.current = null;
    baseline.current = formSnapshot;
  }, [formSnapshot, hydrations]);
  const errorFormSnapshotRef = useRef<string | null>(null);
  useEffect(() => {
    if (!saveError) {
      errorFormSnapshotRef.current = null;
      return;
    }
    if (errorFormSnapshotRef.current === null) {
      errorFormSnapshotRef.current = formSnapshot;
      return;
    }
    if (errorFormSnapshotRef.current !== formSnapshot) setSaveError(null);
  }, [saveError, formSnapshot]);

  // Move focus to the summary so keyboard and screen-reader users land on it;
  // role="alert" announces it.
  useEffect(() => {
    if (!saveError || !summaryRef.current) return;
    summaryRef.current.focus();
    summaryRef.current.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [saveError]);

  const blocksBySection: Record<ContractBlockSection, BlockRow[]> = useMemo(() => {
    const out: Record<ContractBlockSection, BlockRow[]> = {
      basics: [], scope: [], privacy: [], commercial: [], nda: [], closing: [],
    };
    for (const b of blocks) out[b.section]?.push(b);
    for (const k of Object.keys(out) as ContractBlockSection[]) {
      out[k].sort((a, b) => a.position - b.position);
    }
    return out;
  }, [blocks]);

  function toggleBlock(blockId: number) {
    setBlocks((cur) => cur.map((b) => b.blockId === blockId ? { ...b, included: !b.included } : b));
  }

  function moveBlock(blockId: number, delta: -1 | 1) {
    setBlocks((cur) => {
      const idx = cur.findIndex((b) => b.blockId === blockId);
      if (idx < 0) return cur;
      const target = cur[idx];
      const siblings = cur.filter((b) => b.section === target.section).sort((a, b) => a.position - b.position);
      const sib = siblings.findIndex((b) => b.blockId === blockId);
      const next = sib + delta;
      if (next < 0 || next >= siblings.length) return cur;
      const swap = siblings[next];
      return cur.map((b) => {
        if (b.blockId === target.blockId) return { ...b, position: swap.position };
        if (b.blockId === swap.blockId)   return { ...b, position: target.position };
        return b;
      });
    });
  }

  const createMutation = useMutation({
    // `attempt` is the create attempt this save belongs to; a customer change
    // while it is in flight starts a new one, and the stale save must not
    // leave its draft behind for the new attempt to update.
    mutationFn: async (attempt: number): Promise<number> => {
      if (!customerAccountId) throw new Error('Pick a customer first');
      const fields = {
        language,
        title: title || null,
        eventName: eventName || null,
        eventDate: eventDate || null,
        eventTimeStart: eventTimeStart || null,
        eventTimeEnd: eventTimeEnd || null,
        introText: introText || null,
        outroText: outroText || null,
        issueDate,
        validUntil: validUntil || undefined,
        projectId: projectId ?? null,
        // From a template, the server writes the version's clauses (#1445).
        // Otherwise the block selection is sent with the create so the draft
        // and its blocks commit together: a follow-up update could fail after
        // the draft existed, and saving again then created a second one
        // (issue 1447).
        ...(chosenTemplate
          ? { templateVersionId: chosenTemplate.currentVersionId as number }
          : {
            blocks: blocks.map((b) => ({
              blockId: b.blockId, included: b.included, position: b.position,
            })),
          }),
      };
      let draftId = replayedDraftIdRef.current;
      if (draftId === null) {
        const created = await contractsService.create(
          { customerAccountId, ...fields },
          { idempotencyKey: idempotencyKeyRef.current },
        );
        if (!created.replayed) return created.contract.id;
        // A replay is the draft an earlier, unconfirmed attempt stored, as it
        // was then: anything edited since the lost response is not in it.
        // Apply the current form before leaving the editor, and remember the
        // draft so a failure here is retried as an update, not a new create.
        // The replay also settles whether the earlier attempt committed.
        draftId = created.contract.id;
        if (attemptRef.current === attempt) {
          replayedDraftIdRef.current = draftId;
          outcomeUncertainRef.current = false;
        }
      }
      await contractsService.update(draftId, fields);
      return draftId;
    },
    onSuccess: (createdId) => {
      toast.success(t('contracts.editor.createdToast', 'Contract created.') as string);
      onCreated?.(createdId);
    },
    onError: (err: unknown, attempt) => {
      const view = describeSaveError(err);
      // A key another admin already used can never succeed; start a fresh one.
      if (view.code === 'IDEMPOTENCY_KEY_CONFLICT') idempotencyKeyRef.current = newIdempotencyKey();
      if (attempt === attemptRef.current && (view.kind === 'unconfirmed' || view.kind === 'server')) {
        outcomeUncertainRef.current = true;
      }
      setSaveError(view);
    },
    onSettled: () => { submittingRef.current = false; },
  });

  const updateMutation = useMutation({
    // `lock` replaces the loaded lockVersion when the admin keeps their
    // version over one saved in between.
    mutationFn: async (lock?: number) => {
      if (!numericId) return undefined;
      return contractsService.update(numericId, {
        title: title || null,
        eventName: eventName || null,
        eventDate: eventDate || null,
        eventTimeStart: eventTimeStart || null,
        eventTimeEnd: eventTimeEnd || null,
        introText: introText || null,
        outroText: outroText || null,
        language,
        issueDate,
        validUntil: validUntil || undefined,
        projectId: projectId ?? null,
        blocks: blocks.map((b) => ({
          blockId: b.blockId, included: b.included, position: b.position,
        })),
        lockVersion: lock ?? lockVersion ?? undefined,
        attachments: attachments.map((a) => ({ attachmentId: a.attachmentId, delivery: a.delivery })),
      });
    },
    onSuccess: async (saved) => {
      toast.success(t('contracts.editor.savedToast', 'Contract saved.') as string);
      // Take the saved copy (its new lock version) back into the form, so the
      // page reads clean and the next save is not a conflict of its own making.
      // The save already succeeded: a failed reload must not turn into a save
      // error (and stop a Send), so fall back to the PUT's answer.
      try {
        const fresh = await contractsService.get(numericId as number);
        queryClient.setQueryData(['contract', numericId], fresh);
        hydrate(fresh.contract);
      } catch {
        if (saved?.contract) hydrate(saved.contract);
        void queryClient.invalidateQueries({ queryKey: ['contract', numericId] });
      }
    },
    onError: (err: unknown) => {
      const view = describeSaveError(err);
      if (view.code === 'CONTRACT_CONFLICT') {
        setConflict(true);
        return;
      }
      if (view.kind === 'unconfirmed' || view.kind === 'server') outcomeUncertainRef.current = true;
      setSaveError(view);
    },
    onSettled: () => { submittingRef.current = false; },
  });

  const isSaving = createMutation.isPending || updateMutation.isPending;

  async function saveAsync(): Promise<number | null> {
    if (submittingRef.current) return null;
    submittingRef.current = true;
    setSaveError(null);
    try {
      if (isEdit) {
        await updateMutation.mutateAsync(undefined);
        return numericId;
      }
      return await createMutation.mutateAsync(attemptRef.current);
    } catch {
      // onError has put the reason (or the conflict) on the form.
      return null;
    }
  }

  /** The contract as it is saved now, bypassing the cache. */
  const fetchTheirs = () => contractsService.get(numericId as number);

  async function keepMine() {
    if (submittingRef.current) return;
    setResolving(true);
    try {
      const theirs = await fetchTheirs();
      const lock = theirs.contract.lockVersion ?? undefined;
      setLockVersion(lock ?? null);
      setConflict(false);
      submittingRef.current = true;
      updateMutation.mutate(lock);
    } catch (err) {
      setSaveError(describeSaveError(err));
    } finally {
      setResolving(false);
    }
  }

  async function takeTheirs() {
    setResolving(true);
    try {
      hydrate((await fetchTheirs()).contract);
      setConflict(false);
    } catch (err) {
      setSaveError(describeSaveError(err));
    } finally {
      setResolving(false);
    }
  }

  // Localised label + corrective action for a field the server rejected.
  // The server's own message is technical English ("Invalid value"), so it is
  // never shown.
  function fieldProblem(field: string): { label: string; message: string } {
    const tooLong = t('contracts.editor.errors.tooLong', 'Keep it to 255 characters or fewer') as string;
    const invalidDate = t('contracts.editor.errors.invalidDate', 'Enter a valid date') as string;
    const invalidTime = t('contracts.editor.errors.invalidTime', 'Enter a time as HH:MM') as string;
    const invalidText = t('contracts.editor.errors.invalidText', 'Check this text') as string;
    switch (field) {
      case 'customerAccountId':
        return { label: t('contracts.editor.customer', 'Customer') as string, message: t('contracts.editor.errors.customerRequired', 'Pick a customer') as string };
      case 'title':
        return { label: t('contracts.editor.titleField', 'Contract title') as string, message: tooLong };
      case 'eventName':
        return { label: t('contracts.editor.eventName', 'Event name') as string, message: tooLong };
      case 'issueDate':
        return { label: t('contracts.editor.issueDate', 'Issue date') as string, message: invalidDate };
      case 'validUntil':
        return { label: t('contracts.editor.validUntil', 'Sign by (optional)') as string, message: invalidDate };
      case 'eventDate':
        return { label: t('contracts.editor.eventDate', 'Event date') as string, message: invalidDate };
      case 'eventTimeStart':
        return { label: t('contracts.editor.eventTimeStart', 'Start') as string, message: invalidTime };
      case 'eventTimeEnd':
        return { label: t('contracts.editor.eventTimeEnd', 'End') as string, message: invalidTime };
      case 'language':
        return { label: t('contracts.editor.language', 'Language') as string, message: t('contracts.editor.errors.invalidLanguage', 'Pick a language') as string };
      case 'introText':
        return { label: t('contracts.editor.intro', 'Intro text (optional)') as string, message: invalidText };
      case 'outroText':
        return { label: t('contracts.editor.outro', 'Closing text (optional)') as string, message: invalidText };
      case 'blocks':
        return { label: t('contracts.editor.errors.blocksLabel', 'Blocks') as string, message: t('contracts.editor.errors.checkBlocks', 'Check the block selection') as string };
      case 'Idempotency-Key':
        return { label: t('contracts.editor.errors.requestLabel', 'Request') as string, message: t('contracts.editor.errors.reloadAndRetry', 'Reload the page and try again') as string };
      default:
        return { label: field, message: t('contracts.editor.errors.checkValue', 'Check this value') as string };
    }
  }

  function fieldError(field: string): string | undefined {
    if (saveError?.kind !== 'validation' || !saveError.fields.includes(field)) return undefined;
    return fieldProblem(field).message;
  }

  function savedStateSentence(view: SaveErrorView): string {
    // A retry already found the draft an earlier attempt created; what failed
    // is applying the latest edits to it.
    // A 5xx can arrive after the write committed, so it proves no more than a
    // lost response does, and a later refusal does not undo an earlier
    // uncertain attempt.
    const uncertain = view.kind === 'unconfirmed' || view.kind === 'server' || outcomeUncertainRef.current;
    if (!isEdit && replayedDraftIdRef.current !== null) {
      return uncertain
        ? t('contracts.editor.errors.createdChangesUnconfirmed', 'The draft was saved, but we could not confirm whether your latest changes were. Saving again is safe.') as string
        : t('contracts.editor.errors.createdChangesNotSaved', 'The draft was saved, but your latest changes were not. Saving again applies them.') as string;
    }
    if (uncertain) {
      return isEdit
        ? t('contracts.editor.errors.updateUnconfirmed', 'We could not confirm whether your changes were saved. Saving again is safe.') as string
        : t('contracts.editor.errors.createUnconfirmed', 'We could not confirm whether the draft was saved. Saving again is safe — it will not create a second draft.') as string;
    }
    return isEdit
      ? t('contracts.editor.errors.updateNotSaved', 'Your changes were not saved.') as string
      : t('contracts.editor.errors.createNotSaved', 'The draft was not saved.') as string;
  }

  function saveErrorDetail(view: SaveErrorView): React.ReactNode {
    switch (view.kind) {
      case 'validation':
        return (
          <>
            <p className="mt-2">{t('contracts.editor.errors.fieldsHeading', 'Please check the following:')}</p>
            <ul className="list-disc ml-5 mt-1">
              {view.fields.map((field) => {
                const { label, message } = fieldProblem(field);
                return <li key={field}>{`${label}: ${message}`}</li>;
              })}
            </ul>
          </>
        );
      case 'server':
        return <p className="mt-1">{t('contracts.editor.errors.unexpected', 'An unexpected error occurred on the server.')}</p>;
      case 'rejected':
        return (
          <p className="mt-1">
            {view.code === 'PROJECT_CUSTOMER_MISMATCH'
              ? t('projects.error.customerMismatch', 'That belongs to a different customer than this project.')
              : (view.message || t('contracts.editor.saveError', 'Save failed'))}
          </p>
        );
      case 'local':
        return <p className="mt-1">{view.message || t('contracts.editor.saveError', 'Save failed')}</p>;
      default:
        return null;
    }
  }

  // Unsaved: the form differs from what the last load put in it. A new
  // contract is unsaved until it is created.
  const dirty = !isEdit || (baseline.current !== null && formSnapshot !== baseline.current);
  const valid = isEdit || !!customerAccountId;
  useEffect(() => {
    onStateChange?.({ dirty, busy: isSaving || resolving, valid });
  }, [dirty, isSaving, resolving, valid, onStateChange]);

  useImperativeHandle(ref, () => ({
    save: saveAsync,
    discard: () => { if (existing) hydrate(existing.contract); },
  }));

  if (isEdit && existingLoading) return <Loading />;

  const fieldErrorClass = 'mt-1 text-sm text-danger-text';
  const textareaClass = (invalid: boolean) =>
    `w-full px-3 py-2 rounded-md border ${invalid ? 'border-danger' : 'border-line-strong'} bg-panel text-sm`;

  return (
    <div>
      {conflict && (
        <div role="alert" className="mb-4 p-3 rounded-md border border-warning-line bg-warning-soft text-sm text-warning-text flex flex-wrap items-center gap-3">
          <p className="flex-1">
            <strong>{t('contracts.editor.conflictTitle', 'Changed by someone else.')}</strong>{' '}
            {t('contracts.editor.conflictBody', 'This contract was saved elsewhere while you were editing. Your changes are still here and were not saved.')}
          </p>
          <Button variant="outline" size="sm" onClick={keepMine} disabled={resolving || isSaving}>
            {t('contracts.editor.keepMine', 'Keep mine')}
          </Button>
          <Button variant="outline" size="sm" onClick={takeTheirs} disabled={resolving || isSaving}>
            {t('contracts.editor.takeTheirs', 'Take theirs')}
          </Button>
        </div>
      )}
      {saveError && (
        <div
          ref={summaryRef}
          role="alert"
          tabIndex={-1}
          className="mb-4 p-3 rounded-md border border-danger-line bg-danger-soft text-sm text-danger-text focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <p className="font-medium">{savedStateSentence(saveError)}</p>
          {saveErrorDetail(saveError)}
          {saveError.requestId && (
            <p className="mt-2 text-xs">
              {`${t('contracts.editor.errors.referenceId', 'Reference ID')}: ${saveError.requestId}`}
            </p>
          )}
        </div>
      )}

      {/* Scalars */}
      <Card padding="lg" className="mb-4">
        {!isEdit && (
          <div className="mb-4">
            <label className="block text-sm font-medium mb-1">
              {t('contracts.editor.customer', 'Customer')}
            </label>
            <CustomerPicker
              value={customerAccountId}
              label={customerLabel}
              isPassive={customerIsPassive}
              onSelect={(c) => {
                setCustomerAccountId(c.id);
                setCustomerLabel(
                  c.companyName
                  || [c.firstName, c.lastName].filter(Boolean).join(' ')
                  || c.displayName
                  || c.email
                  || `#${c.id}`,
                );
                setCustomerIsPassive(Boolean(c.isPassive));
              }}
              onCreate={(c) => {
                setCustomerAccountId(c.id);
                setCustomerLabel(
                  c.companyName
                  || [c.firstName, c.lastName].filter(Boolean).join(' ')
                  || c.displayName
                  || c.email
                  || `#${c.id}`,
                );
                setCustomerIsPassive(Boolean(c.isPassive));
              }}
              onClear={() => { setCustomerAccountId(null); setCustomerLabel(''); setCustomerIsPassive(false); }}
              searchPlaceholder={t('contracts.editor.searchCustomer', 'Search by email…') as string}
            />
            {fieldError('customerAccountId') && (
              <p className={fieldErrorClass}>{fieldError('customerAccountId')}</p>
            )}
          </div>
        )}

        {!isEdit && (
          <div className="mb-4">
            <label htmlFor="contract-template-choice" className="block text-sm font-medium mb-1">
              {t('contracts.editor.template', 'Start from template')}
            </label>
            <select
              id="contract-template-choice"
              value={templateChoice ?? ''}
              onChange={(e) => setTemplateChoice(e.target.value === 'none' ? 'none' : Number(e.target.value))}
              className={textareaClass(false)}
            >
              {templateChoice === null && <option value="">…</option>}
              {usableTemplates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>
                  {tpl.name}{tpl.isDefault ? ` (${t('contracts.templates.default', 'Default')})` : ''}
                </option>
              ))}
              <option value="none">{t('contracts.editor.templateNone', 'No template — pick the clauses below')}</option>
            </select>
            <p className="text-xs text-muted mt-1">
              {chosenTemplate
                ? t('contracts.editor.templateHint', 'The contract starts with this template\'s clauses and texts. You can adjust them once it\'s created.')
                : t('contracts.editor.templateNoneHint', 'Pick the clauses yourself below.')}
            </p>
          </div>
        )}

        {/* Project link (renders only when the projects feature is on). */}
        <div className="mb-4">
          <ProjectSelect
            label={t('projects.picker.label', 'Project') as string}
            value={projectId}
            customerAccountId={customerAccountId}
            onChange={setProjectId}
          />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="block text-sm font-medium mb-1">
              {t('contracts.editor.titleField', 'Contract title')}
            </label>
            <Input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('contracts.editor.titlePlaceholder', 'e.g. Wedding contract Doe / Müller') as string}
              error={fieldError('title')}
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">
              {t('contracts.editor.language', 'Language')}
            </label>
            <select
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              aria-invalid={fieldError('language') ? 'true' : undefined}
              aria-describedby={fieldError('language') ? 'contract-language-error' : undefined}
              className={textareaClass(Boolean(fieldError('language')))}
            >
              <option value="de">Deutsch</option>
              <option value="en">English</option>
            </select>
            {fieldError('language') && (
              <p id="contract-language-error" className={fieldErrorClass}>{fieldError('language')}</p>
            )}
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">
              {t('contracts.editor.issueDate', 'Issue date')}
            </label>
            <LocalizedDateInput value={issueDate} onChange={setIssueDate} error={fieldError('issueDate')} />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">
              {t('contracts.editor.validUntil', 'Sign by (optional)')}
            </label>
            <LocalizedDateInput value={validUntil} onChange={setValidUntil} error={fieldError('validUntil')} />
          </div>
        </div>

        {/* Event snapshot fields. Match the quote editor so the chain
            quote → contract → invoice carries the same labels. When
            createFromQuote drafts a contract from an accepted quote
            these come prefilled from the quote. */}
        <div className="mt-4 pt-4 border-t border-line">
          <h3 className="text-sm font-semibold mb-2">
            {t('contracts.editor.eventSection', 'Event (optional)')}
          </h3>
          <p className="text-xs text-muted mb-3">
            {t('contracts.editor.eventHelp',
              'Snapshotted onto the contract and propagated to any event / invoice generated from it. Set this so the customer portal and dunning emails show the right "Wedding Doe / Müller" label.')}
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="md:col-span-2">
              <label className="block text-sm font-medium mb-1">
                {t('contracts.editor.eventName', 'Event name')}
              </label>
              <Input
                type="text"
                value={eventName}
                onChange={(e) => setEventName(e.target.value)}
                placeholder={t('contracts.editor.eventNamePlaceholder',
                  'e.g. Wedding Doe / Müller') as string}
                error={fieldError('eventName')}
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">
                {t('contracts.editor.eventDate', 'Event date')}
              </label>
              <LocalizedDateInput value={eventDate} onChange={setEventDate} error={fieldError('eventDate')} />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-sm font-medium mb-1">
                  {t('contracts.editor.eventTimeStart', 'Start')}
                </label>
                <TimeField value={eventTimeStart} onChange={setEventTimeStart} />
                {fieldError('eventTimeStart') && (
                  <p className={fieldErrorClass}>{fieldError('eventTimeStart')}</p>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">
                  {t('contracts.editor.eventTimeEnd', 'End')}
                </label>
                <TimeField value={eventTimeEnd} onChange={setEventTimeEnd} />
                {fieldError('eventTimeEnd') && (
                  <p className={fieldErrorClass}>{fieldError('eventTimeEnd')}</p>
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="mt-3">
          <label className="block text-sm font-medium mb-1">
            {t('contracts.editor.intro', 'Intro text (optional)')}
          </label>
          <textarea
            value={introText}
            onChange={(e) => setIntroText(e.target.value)}
            rows={3}
            aria-invalid={fieldError('introText') ? 'true' : undefined}
            aria-describedby={fieldError('introText') ? 'contract-intro-error' : undefined}
            className={textareaClass(Boolean(fieldError('introText')))}
          />
          {fieldError('introText') && (
            <p id="contract-intro-error" className={fieldErrorClass}>{fieldError('introText')}</p>
          )}
        </div>
        <div className="mt-3">
          <label className="block text-sm font-medium mb-1">
            {t('contracts.editor.outro', 'Closing text (optional)')}
          </label>
          <textarea
            value={outroText}
            onChange={(e) => setOutroText(e.target.value)}
            rows={2}
            aria-invalid={fieldError('outroText') ? 'true' : undefined}
            aria-describedby={fieldError('outroText') ? 'contract-outro-error' : undefined}
            className={textareaClass(Boolean(fieldError('outroText')))}
          />
          {fieldError('outroText') && (
            <p id="contract-outro-error" className={fieldErrorClass}>{fieldError('outroText')}</p>
          )}
        </div>
      </Card>

      {/* Disclaimer banner */}
      <div className="mb-4 p-3 rounded-md border border-warning-line bg-warning-soft text-sm text-warning-text">
        <p className="font-medium mb-1">
          {t('contracts.editor.disclaimerTitle', 'Legal review recommended')}
        </p>
        <p className="text-xs">
          {t('contracts.editor.disclaimerBody', 'The seeded block texts are examples written by the maintainer, not by a lawyer. Before you send a contract, have the blocks you include reviewed for your jurisdiction and use case — you remain responsible for its content. This does not stop you saving a draft.')}
          {' '}
          <a
            href={CRM_DISCLAIMER_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-medium"
          >
            {t('contracts.editor.disclaimerLink', 'Read the CRM disclaimer')}
          </a>
        </p>
        <p className="text-xs mt-2 pt-2 border-t border-warning-line">
          {t('contracts.editor.schriftformWarning',
            'Signature type: simple electronic signature (SES). Sufficient for routine photography contracts in CH / DE / AT / FL. NOT sufficient for documents that legally require Schriftform / form qualifiée: Bürgschaft (DE § 766 BGB), Verbraucherdarlehensvertrag (DE § 492 BGB), befristete Arbeitsverträge (DE § 14 Abs. 4 TzBfG), and similar. For those, a qualified electronic signature (QES) from a Trust Service Provider is required — picpeak does not provide QES.')}
        </p>
      </div>

      {fieldError('blocks') && (
        <p className={`${fieldErrorClass} mb-3`}>{fieldError('blocks')}</p>
      )}

      {(isEdit || templateChoice === 'none') && CONTRACT_SECTIONS.map((section) => (
        <Card key={section} padding="lg" className="mb-3">
          <h2 className="text-lg font-semibold mb-2">
            {t(`contracts.sections.${section}`, section)}
          </h2>
          {blocksBySection[section].length === 0 ? (
            <p className="text-sm text-muted">
              {t('contracts.editor.noBlocksInSection', 'No blocks for this section yet.')}
            </p>
          ) : (
            <ul className="space-y-2">
              {blocksBySection[section].map((b) => (
                <li
                  key={b.blockId}
                  className="flex items-start gap-3 p-2 rounded border border-line"
                >
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={b.included}
                    onChange={() => toggleBlock(b.blockId)}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-sm">{displayContractBlockName(t, b)}</span>
                      {b.isSystem && (
                        <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-fill">
                          {t('contracts.editor.systemBadge', 'System')}
                        </span>
                      )}
                    </div>
                    {b.description && (
                      <p className="text-xs text-muted mt-1">{b.description}</p>
                    )}
                  </div>
                  <div className="flex flex-col gap-1">
                    <button
                      type="button"
                      className="px-2 py-0.5 text-xs rounded border border-line-strong"
                      onClick={() => moveBlock(b.blockId, -1)}
                    >↑</button>
                    <button
                      type="button"
                      className="px-2 py-0.5 text-xs rounded border border-line-strong"
                      onClick={() => moveBlock(b.blockId, 1)}
                    >↓</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ))}

      {isEdit && (
        <Card padding="lg" className="mb-3">
          <h2 className="text-lg font-semibold mb-2">{t('contracts.attachments.heading', 'Attachments')}</h2>
          <AttachmentListEditor idPrefix="contract-attachment" value={attachments} onChange={setAttachments} />
        </Card>
      )}

      {isEdit && numericId !== null && (
        <SignersEditorCard contractId={numericId} customerName={customerLabel || null} />
      )}

      {isEdit && (existing?.contract.textSections || []).length > 0 && (
        <Card padding="lg" className="mb-3">
          <h2 className="text-lg font-semibold mb-2">{t('contracts.editor.textSections', 'Free-text sections')}</h2>
          <p className="text-xs text-muted mb-2">
            {t('contracts.editor.textSectionsHint', 'These come from the template and stay as they are when you save.')}
          </p>
          <ul className="space-y-2">
            {(existing?.contract.textSections || []).map((s) => (
              <li key={s.id} className="p-2 rounded border border-line">
                <p className="text-sm font-medium">{s.heading || t(`contracts.sections.${s.section}`, s.section)}</p>
                <p className="text-xs text-soft whitespace-pre-line line-clamp-3">
                  {s.body[language as keyof typeof s.body] || s.body.en || s.body.de || ''}
                </p>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
});
ContractForm.displayName = 'ContractForm';

/**
 * /contracts/new: the contract form before the draft exists. Cancel leaves
 * without saving; "Create draft" in the save bar creates it and opens its
 * page, where preview, signers and attachments follow.
 */
export const ContractEditorPage: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { unguarded } = useLeaveGuard();
  const formRef = useRef<ContractFormHandle>(null);
  const [state, setState] = useState<ContractFormState>({ dirty: true, busy: false, valid: false });
  const [createdId, setCreatedId] = useState<number | null>(null);
  useEffect(() => {
    if (createdId) navigate(`/admin/clients/contracts/${createdId}`, { replace: true });
  }, [createdId, navigate]);

  return (
    <div>
      <DocumentHeader
        title={t('contracts.editor.titleNew', 'New contract')}
        actions={(
          <Button variant="ghost" onClick={() => unguarded(() => navigate('/admin/clients/contracts'))} disabled={state.busy}>
            {t('common.cancel', 'Cancel')}
          </Button>
        )}
      />
      <ContractForm ref={formRef} onStateChange={setState} onCreated={setCreatedId} />
      <SettingsSaveBar
        isDirty={!createdId}
        isSaving={state.busy}
        canSave={state.valid}
        saveLabel={t('contracts.editor.create', 'Create draft')}
        onSave={() => { void formRef.current?.save(); }}
        onDiscard={() => navigate('/admin/clients/contracts')}
      />
    </div>
  );
};
