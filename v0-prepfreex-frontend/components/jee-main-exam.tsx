'use client';

import { ReactNode, useEffect, useRef, useState } from 'react';
import { apiClient } from '../lib/api-client';

export type CbtQuestion = {
  question_uid: string; subject: string; type: 'single' | 'numerical' | 'multiple';
  saved_option?: string | null; saved_numerical?: number | null; is_marked?: boolean;
};
type Saved = { value: string; review: boolean };
const subjects = ['Physics', 'Chemistry', 'Mathematics'];
export function paletteState(visited: boolean, value: string, review: boolean) {
  return review ? (value !== '' ? 'answered-review' : 'review') : value !== '' ? 'answered' : visited ? 'not-answered' : 'not-visited';
}
const labels: Record<string, string> = { answered: 'Answered', 'not-answered': 'Not answered', 'not-visited': 'Not visited', review: 'Marked for review', 'answered-review': 'Answered & marked for review' };

export function JeeMainExam({ assessmentId, questions, candidate, renderQuestion, onSubmit }: {
  assessmentId: string; questions: CbtQuestion[]; candidate: string;
  renderQuestion: (index: number, value: string, change: (value: string) => void) => ReactNode;
  onSubmit: () => Promise<boolean>;
}) {
  const [index, setIndex] = useState(0);
  const [saved, setSaved] = useState<Record<number, Saved>>(() => Object.fromEntries(questions.map((q, i) => [i, { value: q.type === 'numerical' ? q.saved_numerical == null ? '' : String(q.saved_numerical) : q.saved_option || '', review: !!q.is_marked }])));
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [visited, setVisited] = useState<number[]>([]);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [ready, setReady] = useState(false);
  const deadline = useRef(0);
  const enteredAt = useRef(Date.now());
  const submitting = useRef(false);
  const autoAttempted = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const submitCallback = useRef(onSubmit); submitCallback.current = onSubmit;
  const storageKey = `prepfreex_cbt_${assessmentId}`;
  const current = questions[index];
  const value = drafts[index] ?? saved[index]?.value ?? '';
  const subject = current.subject;
  const section = current.type === 'numerical' ? 'B' : 'A';
  const sectionIndexes = questions.map((q, i) => ({ q, i })).filter(({ q }) => q.subject === subject && (q.type === 'numerical' ? 'B' : 'A') === section).map(({ i }) => i);
  const state = (i: number) => paletteState(visited.includes(i), saved[i]?.value || '', !!saved[i]?.review);
  const counts = Object.fromEntries(Object.keys(labels).map(s => [s, questions.filter((_, i) => state(i) === s).length]));

  const finish = async () => {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setError('');
    try {
      const success = await submitCallback.current();
      if (success) { localStorage.removeItem(storageKey); localStorage.removeItem('prepfreex_active_mock'); }
      else setError('Submission failed. Your saved responses are retained. Please retry Submit.');
    } catch { setError('Could not reach the server. Your saved responses are retained; retry Submit.'); }
    finally { submitting.current = false; setBusy(false); }
  };
  const finishRef = useRef(finish); finishRef.current = finish;

  useEffect(() => {
    try {
      const local = JSON.parse(localStorage.getItem(storageKey) || '{}');
      if (local.uids?.join('|') === questions.map(q => q.question_uid).join('|')) {
        setVisited((local.visited || []).filter((i: number) => Number.isInteger(i) && i >= 0 && i < questions.length));
        if (Number.isInteger(local.index) && local.index >= 0 && local.index < questions.length) setIndex(local.index);
        setDrafts(local.drafts || {});
      }
    } catch { /* Server-saved responses still restore if local draft storage is unavailable. */ }
    setReady(true);
  }, [assessmentId]);

  useEffect(() => {
    if (!ready) return;
    setVisited(prev => prev.includes(index) ? prev : [...prev, index]); enteredAt.current = Date.now();
  }, [index, ready]);
  useEffect(() => {
    if (!ready) return;
    try { localStorage.setItem(storageKey, JSON.stringify({ index, visited, drafts, uids: questions.map(q => q.question_uid) })); } catch { /* Saving answers to the server remains available. */ }
  }, [index, visited, drafts, ready]);

  useEffect(() => {
    let cancelled = false;
    const sync = async () => {
      try {
        const status = await apiClient.getAssessmentStatus(assessmentId);
        if (cancelled) return;
        deadline.current = Date.now() + status.remaining_seconds * 1000;
        setRemaining(status.remaining_seconds);
      } catch { if (!cancelled) setError('Timer synchronisation failed. Reconnecting to the server…'); }
    };
    sync(); const resync = window.setInterval(sync, 30000);
    const tick = window.setInterval(() => {
      if (!deadline.current) return;
      const seconds = Math.max(0, Math.ceil((deadline.current - Date.now()) / 1000)); setRemaining(seconds);
      if (!seconds && !autoAttempted.current) { autoAttempted.current = true; finishRef.current(); }
    }, 1000);
    const unload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', unload);
    return () => { cancelled = true; clearInterval(resync); clearInterval(tick); window.removeEventListener('beforeunload', unload); };
  }, [assessmentId]);

  const save = async (review: boolean) => {
    if (busy || remaining === null || remaining === 0) return;
    if (current.type === 'numerical' && value !== '' && !/^-?\d+$/.test(value)) { setError('Enter an integer, or clear the response.'); return; }
    setBusy(true); setError('');
    try {
      await apiClient.saveResponse(assessmentId, current.question_uid, {
        selected_option: current.type === 'numerical' ? null : value || null,
        numerical_entered: current.type === 'numerical' && value !== '' ? Number(value) : null,
        is_marked_review: review,
        time_spent_seconds: Math.min(10800, Math.floor((Date.now() - enteredAt.current) / 1000)),
      });
      setSaved(prev => ({ ...prev, [index]: { value, review } }));
      setDrafts(prev => { const next = { ...prev }; delete next[index]; return next; });
      enteredAt.current = Date.now(); setIndex((index + 1) % questions.length);
    } catch (e: any) { setError(e.message || 'Response not saved. Please retry.'); }
    finally { setBusy(false); }
  };
  const change = (value: string) => { setDrafts(prev => ({ ...prev, [index]: value })); setError(''); };
  const time = remaining === null ? 'Syncing…' : [Math.floor(remaining / 3600), Math.floor(remaining % 3600 / 60), remaining % 60].map(n => String(n).padStart(2, '0')).join(':');
  const unsaved = Object.entries(drafts).filter(([i, v]) => v !== (saved[Number(i)]?.value || '')).length;

  useEffect(() => { if (confirm) dialog.current?.showModal(); }, [confirm]);

  return <main className="cbt-shell">
    <header className="cbt-header"><div><strong>JEE Main · Paper 1</strong><span>PrepFreeX practice examination</span></div><div className={remaining !== null && remaining < 300 ? 'cbt-clock urgent' : 'cbt-clock'}>Time Left: <strong aria-live="off">{time}</strong></div><button onClick={() => document.documentElement.requestFullscreen?.().catch(() => {})}>Full screen</button></header>
    <nav className="cbt-subjects" aria-label="Subjects">{subjects.map(s => <button disabled={busy} key={s} aria-current={subject === s ? 'page' : undefined} onClick={() => setIndex(questions.findIndex(q => q.subject === s))}>{s}</button>)}<span>75 questions · 300 marks</span></nav>
    <div className="cbt-layout"><section className="cbt-paper">
      <nav className="cbt-sections" aria-label="Question sections">{(['A', 'B'] as const).map(s => <button disabled={busy} key={s} className={section === s ? 'active' : ''} onClick={() => setIndex(questions.findIndex(q => q.subject === subject && (q.type === 'numerical' ? 'B' : 'A') === s))}>Section {s} {s === 'A' ? '(20 MCQs)' : '(5 Numerical)'}</button>)}<span>English</span></nav>
      <div className="cbt-question-heading"><strong>Question No. {index % 25 + 1}</strong><span>Marks: <b>+4</b> <em>−1</em></span></div>
      <div className="cbt-question-scroll">
        <p className="cbt-question-kind">{current.type === 'numerical' ? 'Numerical Value Question · Round your answer to the nearest integer' : 'Multiple Choice Question · Only one option is correct'}</p>
        <fieldset disabled={busy || remaining === null || remaining === 0} style={{border:0,padding:0,margin:0,minWidth:0}}>{renderQuestion(index, value, change)}</fieldset>
        {current.type === 'numerical' && <div className="cbt-keypad-wrap"><label htmlFor="cbt-numerical">Your answer</label><input id="cbt-numerical" aria-label="Numerical answer, use the on-screen keypad" readOnly inputMode="none" value={value} /><div className="cbt-keypad" aria-label="Numeric keypad">{['7','8','9','4','5','6','1','2','3','−','0','⌫'].map(key => <button disabled={busy || remaining === 0} key={key} aria-label={key === '⌫' ? 'Backspace' : key === '−' ? 'Toggle negative sign' : key} onClick={() => change(key === '⌫' ? value.slice(0, -1) : key === '−' ? value.startsWith('-') ? value.slice(1) : '-'+value : value.length < 10 ? value+key : value)}>{key}</button>)}</div></div>}
      </div>
      {error && <div className="cbt-error" role="alert">{error}</div>}
      <footer className="cbt-actions"><button disabled={busy || remaining === 0} onClick={() => save(true)}>Mark for Review &amp; Next</button><button disabled={busy || remaining === 0} onClick={() => change('')}>Clear Response</button><button className="cbt-save" disabled={busy || remaining === null || remaining === 0} onClick={() => save(false)}>{busy ? 'Saving…' : 'Save & Next'}</button></footer>
    </section><aside className="cbt-sidebar"><div className="cbt-candidate"><div aria-hidden="true">{candidate.slice(0, 1).toUpperCase()}</div><strong>{candidate}</strong></div>
      <div className="cbt-legend">{Object.entries(labels).map(([s, label]) => <span key={s}><i className={`cbt-status ${s}`}>{counts[s]}</i>{label}</span>)}</div>
      <div className="cbt-palette-title">{subject} · Section {section}</div>
      <div className="cbt-palette" aria-label="Question palette">{sectionIndexes.map(i => <button disabled={busy} key={questions[i].question_uid} className={`cbt-status ${state(i)} ${i === index ? 'current' : ''}`} aria-label={`Question ${i % 25 + 1}: ${labels[state(i)]}`} aria-current={i === index ? 'true' : undefined} onClick={() => setIndex(i)}>{i % 25 + 1}{state(i) === 'answered-review' && <b aria-hidden="true">✓</b>}</button>)}</div>
      <p className="cbt-save-note">Only saved answers are evaluated. Answered questions marked for review are included.</p>
      <button className="cbt-submit" disabled={busy} onClick={() => setConfirm(true)}>Submit</button>
    </aside></div>
    {confirm && <dialog ref={dialog} onCancel={e => { if(busy) e.preventDefault(); else setConfirm(false); }} aria-labelledby="cbt-submit-title" className="cbt-dialog"><h2 id="cbt-submit-title">Submit this paper?</h2><p>{counts.answered + counts['answered-review']} answered of 75. Answers marked for review will also be evaluated.</p>{unsaved > 0 && <p className="cbt-error">{unsaved} unsaved draft(s) will not be evaluated. Return and use Save &amp; Next to save them.</p>}<table><thead><tr><th>Subject</th><th>Saved answers</th></tr></thead><tbody>{subjects.map(s => <tr key={s}><td>{s}</td><td>{questions.filter((q, i) => q.subject === s && saved[i]?.value !== '').length} / 25</td></tr>)}</tbody></table><p>You cannot change answers after submission.</p><div><button autoFocus disabled={busy} onClick={() => setConfirm(false)}>Return to paper</button><button className="cbt-submit" disabled={busy} onClick={finish}>Confirm submission</button></div></dialog>}
  </main>;
}
