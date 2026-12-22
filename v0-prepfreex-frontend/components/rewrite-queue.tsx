'use client';

import React, { useEffect, useRef, useState } from 'react';
import katex from 'katex';
import 'katex/contrib/mhchem';
import {
  Check,
  Download,
  Edit3,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Upload,
  X,
  AlertTriangle,
} from 'lucide-react';

const API_BASE =
  process.env.NEXT_PUBLIC_API_BASE_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  'https://prepfreex-api.onrender.com';

function MathSpan({ text, className = '' }: { text?: string | null; className?: string }) {
  if (!text) return null;
  const parts = text.split(/(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^$]+?\$)/g);
  return (
    <span className={`whitespace-pre-wrap ${className}`}>
      {parts.map((part, idx) => {
        const displayMode =
          (part.startsWith('$$') && part.endsWith('$$')) ||
          (part.startsWith('\\[') && part.endsWith('\\]'));
        const legacyInline = part.startsWith('\\(') && part.endsWith('\\)');
        if (displayMode || legacyInline || (part.startsWith('$') && part.endsWith('$') && part.length > 2)) {
          const w = displayMode || legacyInline ? 2 : 1;
          try {
            const html = katex.renderToString(part.slice(w, -w), {
              throwOnError: false,
              displayMode,
            });
            return <span key={idx} dangerouslySetInnerHTML={{ __html: html }} className="inline-katex px-0.5" />;
          } catch {
            return <code key={idx} className="text-violet-600 bg-slate-100 px-1 rounded">{part}</code>;
          }
        }
        return <span key={idx}>{part}</span>;
      })}
    </span>
  );
}

export function RewriteQueueView() {
  const [summary, setSummary] = useState<any>({});
  const [chapters, setChapters] = useState<any[]>([]);
  const [drafts, setDrafts] = useState<any[]>([]);
  const [subject, setSubject] = useState<string>('ALL');
  const [unitCode, setUnitCode] = useState<string>('ALL');
  const [groqFilter, setGroqFilter] = useState<string>('ALL');
  const [reviewer, setReviewer] = useState<'Gaurav' | 'Abhinash'>('Gaurav');
  const [loading, setLoading] = useState(false);
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [pendingIds, setPendingIds] = useState<Record<string, boolean>>({});
  const [editingUid, setEditingUid] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<any>({});
  const fileRef = useRef<HTMLInputElement | null>(null);

  const loadSummaryAndChapters = async (subj = subject) => {
    const [sRes, cRes] = await Promise.all([
      fetch(`${API_BASE}/api/v1/rewrites/summary`),
      fetch(`${API_BASE}/api/v1/rewrites/chapters?subject=${encodeURIComponent(subj)}`),
    ]);
    if (sRes.ok) setSummary(await sRes.json());
    if (cRes.ok) setChapters((await cRes.json()).chapters || []);
  };

  const loadPending = async (subj = subject, gStatus = groqFilter) => {
    setLoading(true);
    try {
      const res = await fetch(
        `${API_BASE}/api/v1/rewrites/pending?subject=${encodeURIComponent(subj)}&groq_status=${encodeURIComponent(gStatus)}&limit=100`
      );
      if (res.ok) setDrafts((await res.json()).drafts || []);
    } finally {
      setLoading(false);
    }
  };

  const refreshAll = async () => {
    await Promise.all([loadSummaryAndChapters(), loadPending()]);
  };

  useEffect(() => {
    refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subject, groqFilter]);

  const handleExport = async () => {
    setBusyMsg('Exporting next 150 NEEDS_REWRITE questions...');
    try {
      const res = await fetch(
        `${API_BASE}/api/v1/rewrites/export?subject=${encodeURIComponent(subject)}&unit_code=${encodeURIComponent(unitCode)}&limit=150`
      );
      if (!res.ok) throw new Error('Export failed');
      const data = await res.json();
      const blob = new Blob([JSON.stringify(data.questions || [], null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `rewrite_batch_${subject.toLowerCase()}_${unitCode.toLowerCase()}_${data.count || 0}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setBusyMsg(`Downloaded ${data.count || 0} questions for ChatGPT.`);
    } catch (e: any) {
      setBusyMsg(e?.message || 'Export error');
    }
  };

  const handleImportFile = async (file: File) => {
    setBusyMsg('Uploading rewritten JSON into safe review queue...');
    try {
      const parsed = JSON.parse(await file.text());
      const res = await fetch(`${API_BASE}/api/v1/rewrites/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Import failed');
      setBusyMsg(`Imported ${data.imported_count} drafts (${data.skipped_count} skipped).`);
      await refreshAll();
    } catch (e: any) {
      setBusyMsg(`Import error: ${e?.message || 'Invalid JSON'}`);
    }
  };

  const handleGroqCheck = async () => {
    setBusyMsg('Running Groq blind-solver 2nd check (up to 25 pending)...');
    try {
      const res = await fetch(`${API_BASE}/api/v1/rewrites/groq-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 25 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Groq check failed');
      setBusyMsg(`Groq checked ${data.checked}: ${data.matched} matched, ${data.mismatch} mismatches, ${data.errors} errors.`);
      await refreshAll();
    } catch (e: any) {
      setBusyMsg(`Groq error: ${e?.message || 'Network error'}`);
    }
  };

  const handleApproveTop50 = async () => {
    const batch = drafts.slice(0, 50);
    if (batch.length === 0) return;
    if (!window.confirm(`Approve and push ${batch.length} rewritten question(s) live to verified_questions & completed_questions?`)) {
      return;
    }
    const uids = batch.map(d => d.question_uid);
    setBusyMsg(`Approving ${uids.length} rewrites...`);
    try {
      const res = await fetch(`${API_BASE}/api/v1/rewrites/approve-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Reviewer': reviewer },
        body: JSON.stringify({ question_uids: uids, limit: 50 }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Batch approve failed');
      const approvedSet = new Set<string>(data.approved_uids || uids);
      setDrafts(prev => prev.filter(d => !approvedSet.has(d.question_uid)));
      setBusyMsg(`Approved ${data.approved_count} rewritten question(s) live!`);
      await loadSummaryAndChapters();
    } catch (e: any) {
      setBusyMsg(`Batch approve error: ${e?.message || 'Network error'}`);
    }
  };

  const handleAction = async (uid: string, action: 'approve' | 'reject') => {
    if (pendingIds[uid]) return;
    const prev = drafts;
    setPendingIds(p => ({ ...p, [uid]: true }));
    setDrafts(d => d.filter(x => x.question_uid !== uid));
    try {
      const res = await fetch(`${API_BASE}/api/v1/rewrites/${encodeURIComponent(uid)}/${action}`, {
        method: 'POST',
        headers: { 'X-Reviewer': reviewer },
      });
      if (!res.ok) {
        setDrafts(prev);
        const err = await res.json().catch(() => ({}));
        alert(err.detail || `Failed to ${action} rewrite.`);
        return;
      }
      loadSummaryAndChapters();
    } catch {
      setDrafts(prev);
    } finally {
      setPendingIds(p => {
        const next = { ...p };
        delete next[uid];
        return next;
      });
    }
  };

  const handleSaveEdit = async (uid: string) => {
    const res = await fetch(`${API_BASE}/api/v1/rewrites/${encodeURIComponent(uid)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(editDraft),
    });
    if (res.ok) {
      const data = await res.json();
      setDrafts(prev => prev.map(d => (d.question_uid === uid ? data.draft : d)));
      setEditingUid(null);
    }
  };

  const cards = [
    { label: 'Needs Rewrite', value: summary.needs_rewrite ?? 0, tone: 'text-amber-700 bg-amber-50 border-amber-200' },
    { label: 'Needs Image', value: summary.needs_rewrite_with_image ?? 0, tone: 'text-rose-700 bg-rose-50 border-rose-200' },
    { label: 'Pending Check', value: summary.pending_drafts ?? 0, tone: 'text-indigo-700 bg-indigo-50 border-indigo-200' },
    { label: 'Groq Mismatches', value: summary.groq_mismatch ?? 0, tone: 'text-red-700 bg-red-50 border-red-200' },
    { label: 'Rewritten Done', value: summary.rewritten_verified ?? 0, tone: 'text-emerald-700 bg-emerald-50 border-emerald-200' },
    { label: 'Original Safe', value: summary.original ?? 0, tone: 'text-slate-700 bg-slate-50 border-slate-200' },
  ];

  return (
    <div className="space-y-5 max-w-7xl mx-auto pb-16">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
            <ShieldCheck className="h-6 w-6 text-indigo-600" />
            Rewrite Queue (Licensing-Safe)
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Export PDF/PYQ questions → rewrite in ChatGPT → run Groq 2nd check → approve side-by-side.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs font-semibold">
            {(['Gaurav', 'Abhinash'] as const).map(who => (
              <button
                key={who}
                onClick={() => setReviewer(who)}
                className={`px-3 py-1 rounded-md cursor-pointer ${reviewer === who ? 'bg-indigo-600 text-white' : 'text-slate-600'}`}
              >
                {who}
              </button>
            ))}
          </div>
          <button
            onClick={refreshAll}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold border border-slate-200 bg-white rounded-lg hover:bg-slate-50 cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </button>
        </div>
      </div>

      {/* Live Counters */}
      <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
        {cards.map(c => (
          <div key={c.label} className={`rounded-xl border p-3 ${c.tone}`}>
            <div className="text-[11px] font-bold uppercase tracking-wide opacity-80">{c.label}</div>
            <div className="text-2xl font-extrabold mt-0.5">{c.value}</div>
          </div>
        ))}
      </div>

      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2 justify-between">
          <div className="flex flex-wrap items-center gap-2">
            {['ALL', 'PHYSICS', 'CHEMISTRY', 'MATHEMATICS'].map(s => (
              <button
                key={s}
                onClick={() => { setSubject(s); setUnitCode('ALL'); }}
                className={`px-3 py-1.5 text-xs font-bold rounded-lg border cursor-pointer ${
                  subject === s ? 'bg-slate-900 text-white border-slate-900' : 'bg-white text-slate-600 border-slate-200'
                }`}
              >
                {s}
              </button>
            ))}
            <select
              value={unitCode}
              onChange={e => setUnitCode(e.target.value)}
              className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-700"
            >
              <option value="ALL">All Chapters</option>
              {chapters.map(ch => (
                <option key={ch.unit_code} value={ch.unit_code}>
                  {ch.unit_code} · {ch.chapter_name} ({ch.text_only_count} text)
                </option>
              ))}
            </select>
            <select
              value={groqFilter}
              onChange={e => setGroqFilter(e.target.value)}
              className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-700"
            >
              <option value="ALL">All Pending Drafts</option>
              <option value="MISMATCH">Groq Mismatches Only</option>
              <option value="MATCHED">Groq Matched Only</option>
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handleExport}
              className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" /> Export Next 150 JSON
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json"
              className="hidden"
              onChange={e => {
                const f = e.target.files?.[0];
                if (f) handleImportFile(f);
                e.currentTarget.value = '';
              }}
            />
            <button
              onClick={() => fileRef.current?.click()}
              className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold bg-slate-800 text-white rounded-lg hover:bg-slate-900 cursor-pointer"
            >
              <Upload className="h-3.5 w-3.5" /> Upload Rewritten JSON
            </button>
            <button
              onClick={handleGroqCheck}
              className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold bg-violet-600 text-white rounded-lg hover:bg-violet-700 cursor-pointer"
            >
              <Sparkles className="h-3.5 w-3.5" /> Run Groq 2nd Check
            </button>
            <button
              onClick={handleApproveTop50}
              disabled={drafts.length === 0}
              className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-40 cursor-pointer"
            >
              <Check className="h-3.5 w-3.5" /> Approve Top {Math.min(50, drafts.length) || 50}
            </button>
          </div>
        </div>
        {busyMsg && <div className="text-xs font-semibold text-indigo-700 bg-indigo-50 border border-indigo-200 rounded-lg px-3 py-2">{busyMsg}</div>}
      </div>

      {/* Pending Side-by-Side Cards */}
      {loading ? (
        <div className="text-center py-12 text-sm text-slate-500">Loading pending rewrites...</div>
      ) : drafts.length === 0 ? (
        <div className="text-center py-12 bg-white border border-slate-200 rounded-xl text-sm text-slate-500">
          No pending rewrite drafts yet. Click <strong>Export Next 150 JSON</strong> to start a batch.
        </div>
      ) : (
        <div className="space-y-4">
          {drafts.map(d => {
            const orig = d.original_backup || {};
            const isEditing = editingUid === d.question_uid;
            return (
              <div key={d.question_uid} className="bg-white border border-slate-200 rounded-xl p-4 space-y-3 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-mono font-bold text-slate-700 bg-slate-100 px-2 py-0.5 rounded">{d.question_uid}</span>
                    <span className="font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded">{d.subject}</span>
                    <span className="text-slate-600">{d.primary_topic_code}</span>
                    {d.groq_solver_status === 'MATCHED' && (
                      <span className="font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded">
                        Groq Matched ({d.groq_solver_answer})
                      </span>
                    )}
                    {d.groq_solver_status === 'MISMATCH' && (
                      <span className="font-bold text-red-700 bg-red-50 border border-red-200 px-2 py-0.5 rounded flex items-center gap-1">
                        <AlertTriangle className="h-3 w-3" /> Groq Mismatch (Key: {d.new_correct_option ?? d.new_numerical_target} · Groq: {d.groq_solver_answer})
                      </span>
                    )}
                    {d.shuffle_safe === false && (
                      <span className="font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded">
                        Shuffle Unsafe
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => {
                        setEditingUid(isEditing ? null : d.question_uid);
                        setEditDraft({
                          new_question_text_latex: d.new_question_text_latex,
                          new_correct_option: d.new_correct_option,
                          new_numerical_target: d.new_numerical_target,
                          new_solution_text_latex: d.new_solution_text_latex,
                        });
                      }}
                      className="flex items-center gap-1 px-2.5 py-1 text-xs font-semibold border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
                    >
                      <Edit3 className="h-3 w-3" /> {isEditing ? 'Cancel' : 'Edit'}
                    </button>
                    <button
                      onClick={() => handleAction(d.question_uid, 'reject')}
                      disabled={!!pendingIds[d.question_uid]}
                      className="flex items-center gap-1 px-3 py-1 text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg hover:bg-rose-100 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" /> Reject
                    </button>
                    <button
                      onClick={() => handleAction(d.question_uid, 'approve')}
                      disabled={!!pendingIds[d.question_uid]}
                      className="flex items-center gap-1 px-3.5 py-1 text-xs font-bold text-white bg-emerald-600 rounded-lg hover:bg-emerald-700 cursor-pointer"
                    >
                      <Check className="h-3.5 w-3.5" /> Approve Rewrite
                    </button>
                  </div>
                </div>

                {isEditing ? (
                  <div className="space-y-2 bg-slate-50 p-3 rounded-lg border border-slate-200">
                    <textarea
                      value={editDraft.new_question_text_latex || ''}
                      onChange={e => setEditDraft({ ...editDraft, new_question_text_latex: e.target.value })}
                      className="w-full text-xs p-2 border rounded"
                      rows={3}
                    />
                    <div className="flex gap-2">
                      <input
                        placeholder="Correct Option (A-D)"
                        value={editDraft.new_correct_option || ''}
                        onChange={e => setEditDraft({ ...editDraft, new_correct_option: e.target.value })}
                        className="text-xs p-1.5 border rounded w-40"
                      />
                      <input
                        placeholder="Numerical Target"
                        value={editDraft.new_numerical_target ?? ''}
                        onChange={e => setEditDraft({ ...editDraft, new_numerical_target: e.target.value === '' ? null : Number(e.target.value) })}
                        className="text-xs p-1.5 border rounded w-40"
                      />
                    </div>
                    <textarea
                      value={editDraft.new_solution_text_latex || ''}
                      onChange={e => setEditDraft({ ...editDraft, new_solution_text_latex: e.target.value })}
                      className="w-full text-xs p-2 border rounded"
                      rows={3}
                    />
                    <button
                      onClick={() => handleSaveEdit(d.question_uid)}
                      className="px-3 py-1.5 text-xs font-bold bg-indigo-600 text-white rounded-lg cursor-pointer"
                    >
                      Save Draft Edit
                    </button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                    <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2">
                      <div className="font-bold text-slate-500 uppercase text-[10px]">Old — PDF / PYQ</div>
                      <div className="text-slate-700 leading-relaxed"><MathSpan text={orig.question_text_latex} /></div>
                      <div className="text-[11px] font-semibold text-slate-500">
                        Key: {orig.correct_option ?? orig.numerical_target ?? '—'}
                      </div>
                      {orig.solution_text_latex && (
                        <div className="text-[11px] text-slate-500 border-t border-slate-200 pt-2">
                          <MathSpan text={orig.solution_text_latex} />
                        </div>
                      )}
                    </div>
                    <div className="bg-emerald-50/30 border border-emerald-200 rounded-lg p-3 space-y-2">
                      <div className="font-bold text-emerald-700 uppercase text-[10px]">New — ChatGPT Rewrite</div>
                      <div className="text-slate-900 leading-relaxed"><MathSpan text={d.new_question_text_latex} /></div>
                      {Array.isArray(d.new_options) && d.new_options.length > 0 && (
                        <div className="grid grid-cols-2 gap-1.5 pt-1">
                          {d.new_options.map((o: any, i: number) => {
                            const key = typeof o === 'object' ? o.key : ['A', 'B', 'C', 'D'][i];
                            const txt = typeof o === 'object' ? o.text : o;
                            const isCorr = key === d.new_correct_option;
                            return (
                              <div key={i} className={`p-1.5 rounded border text-[11px] ${isCorr ? 'border-emerald-400 bg-emerald-50 font-semibold' : 'border-slate-200 bg-white'}`}>
                                <span className="font-bold mr-1">{key}.</span><MathSpan text={txt} />
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <div className="text-[11px] font-bold text-emerald-700">
                        Key: {d.new_correct_option ?? d.new_numerical_target ?? '—'}
                      </div>
                      {d.new_solution_text_latex && (
                        <div className="text-[11px] text-slate-800 border-t border-emerald-200 pt-2">
                          <MathSpan text={d.new_solution_text_latex} />
                        </div>
                      )}
                      {d.groq_solver_reasoning && (
                        <div className="text-[11px] text-indigo-800 bg-indigo-50 border border-indigo-200 rounded p-2">
                          <strong>Groq note:</strong> {d.groq_solver_reasoning}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
