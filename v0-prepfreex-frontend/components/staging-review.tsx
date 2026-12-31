'use client';

import React, { useState, useEffect } from 'react';
import katex from 'katex';
import 'katex/contrib/mhchem';
import canonicalTaxonomy from '../lib/canonical-taxonomy.json';

const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://127.0.0.1:8000';
import { 
  CheckCircle2, XCircle, AlertTriangle, ArrowUpRight, RefreshCw, 
  Layers, FileText, Cpu, Check, X, Eye, ChevronDown, ChevronRight, Zap,
  Trash2, Search, BookOpen, ChevronLeft, Edit3, Save, RotateCcw, Filter,
  Award, ShieldCheck, Sparkles
} from 'lucide-react';

function ReviewImage({ src, alt, className }: { src: string; alt: string; className: string }) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  return failed ? (
    <div role="status" className="text-xs text-amber-800 p-2">
      {alt} could not load.{' '}
      <button type="button" className="underline font-semibold" onClick={event => {
        event.stopPropagation();
        setAttempt(value => value + 1);
        setFailed(false);
      }}>Retry image</button>
    </div>
  ) : (
    <img src={attempt ? `${src}?retry=${attempt}` : src} alt={alt} className={className}
      loading="lazy" decoding="async" onError={() => setFailed(true)} />
  );
}

function optionsWithEditedText(options: any, texts: string[]) {
  const original = Array.isArray(options) ? options : (typeof options === 'string' ? JSON.parse(options || '[]') : []);
  return texts.map((text, i) => ({
    ...(typeof original[i] === 'object' ? original[i] : {}),
    key: String.fromCharCode(65 + i), text,
    image_s3_key: original[i]?.image_s3_key || null,
  }));
}

function parseMatchingQuestion(text: string) {
  if (!text) return null;

  // Normalize \textbf{LIST-I} and non-breaking hyphens (\u2011) before matching
  const normText = text
    .replace(/\\textbf\{([^}]*)\}/gi, '$1')
    .replace(/\u2011/g, '-');

  // Case 1: Pipe-separated format
  const pipeMatch = normText.match(/(?:^|\n)\s*(?:Match\s+.*?[\n:]+)?\s*(LIST\s*[-–—:]*\s*I[^\n\|]*)\|\s*(LIST\s*[-–—:]*\s*II[^\n]*)([\s\S]*)/i);
  if (pipeMatch && pipeMatch.index !== undefined) {
    const intro = normText.slice(0, pipeMatch.index).trim();
    const h1 = pipeMatch[1].trim();
    const h2 = pipeMatch[2].trim();
    const lines = pipeMatch[3].trim().split('\n');
    const itemsI: Array<{ label: string; content: string }> = [];
    const itemsII: Array<{ label: string; content: string }> = [];
    const outroLines: string[] = [];
    let isOutro = false;
    for (const l of lines) {
      const lStr = l.trim();
      if (!lStr) continue;
      if (/Choose the correct/i.test(lStr)) isOutro = true;
      if (isOutro) {
        outroLines.push(lStr);
        continue;
      }
      if (lStr.includes('|')) {
        const parts = lStr.split('|');
        const m1 = parts[0].trim().match(/\(?([A-E])\)?\.?\s*(.*)/);
        const m2 = parts[1].trim().match(/\(?([IVXivx0-9]+)\)?\.?\s*(.*)/);
        if (m1 && m2) {
          itemsI.push({ label: m1[1].toUpperCase(), content: m1[2].trim() });
          itemsII.push({ label: m2[1].toUpperCase(), content: m2[2].trim() });
        }
      }
    }
    if (itemsI.length > 0 && itemsII.length > 0) {
      return { intro, titleI: h1, titleII: h2, listI: itemsI, listII: itemsII, outro: outroLines.join('\n') };
    }
  }

  // Case 2: Stacked List-I and List-II format
  const pattern = /(?:^|\n)\s*(?:Match\s+.*?[\n:]+)?\s*(LIST\s*[-–—:]*\s*I\b[^\n]*)([\s\S]*?)(LIST\s*[-–—:]*\s*II\b[^\n]*)([\s\S]*)/i;
  const m = normText.match(pattern);
  if (!m || m.index === undefined) return null;

  const intro = normText.slice(0, m.index).trim();
  const listIHeader = m[1].trim();
  const listIRaw = m[2].trim();
  const listIIHeader = m[3].trim();
  const rest = m[4].trim();

  let listIIRaw = rest;
  let outro = '';
  const outroMatch = rest.match(/(\n\s*(?:Choose the correct answer|Choose the correct option)[^\n]*)/i);
  if (outroMatch && outroMatch.index !== undefined) {
    listIIRaw = rest.slice(0, outroMatch.index).trim();
    outro = rest.slice(outroMatch.index).trim();
  }

  const itemsI: Array<{ label: string; content: string }> = [];
  const regexI = /(?:^|\n)\s*(?:\(?([A-E])\)?\.?)\s+([^\n]+)/g;
  let matchI;
  while ((matchI = regexI.exec(listIRaw)) !== null) {
    itemsI.push({ label: matchI[1].toUpperCase(), content: matchI[2].trim() });
  }

  const itemsII: Array<{ label: string; content: string }> = [];
  const regexII = /(?:^|\n)\s*(?:\(?([IVXivx0-9]+)\)?\.?)\s+([^\n]+)/g;
  let matchII;
  while ((matchII = regexII.exec(listIIRaw)) !== null) {
    itemsII.push({ label: matchII[1].toUpperCase(), content: matchII[2].trim() });
  }

  if (itemsI.length >= 2 && itemsII.length >= 2) {
    return { intro, titleI: listIHeader, titleII: listIIHeader, listI: itemsI, listII: itemsII, outro };
  }
  return null;
}

function MathSpan({ text, className = '' }: { text: string; className?: string }) {
  if (!text) return null;

  const match = parseMatchingQuestion(text);
  if (match) {
    return (
      <div className={`my-1 ${className}`}>
        {match.intro && <div className="font-semibold text-slate-900 mb-2 whitespace-pre-wrap"><MathSpan text={match.intro} /></div>}
        <div className="my-3 border border-slate-200 rounded-xl overflow-hidden bg-white shadow-xs">
          <div className="grid grid-cols-2 bg-slate-100/90 text-slate-700 font-bold text-xs uppercase px-4 py-2 border-b border-slate-200 tracking-wide">
            <div className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-indigo-500" />{match.titleI}</div>
            <div className="flex items-center gap-1.5 pl-3 border-l border-slate-200"><span className="w-2 h-2 rounded-full bg-emerald-500" />{match.titleII}</div>
          </div>
          <div className="divide-y divide-slate-100 text-sm">
            {match.listI.map((itemI, idx) => {
              const itemII = match.listII[idx];
              return (
                <div key={idx} className="grid grid-cols-2 px-4 py-2 items-center hover:bg-slate-50/60">
                  <div className="pr-3 flex items-baseline">
                    <span className="inline-flex items-center justify-center min-w-[20px] px-1 h-5 rounded font-bold text-xs text-indigo-700 bg-indigo-50 mr-2 shrink-0 border border-indigo-200/60">{itemI.label}</span>
                    <span className="text-slate-800 font-medium"><MathSpan text={itemI.content} /></span>
                  </div>
                  <div className="pl-3 border-l border-slate-200 flex items-baseline">
                    {itemII && (
                      <>
                        <span className="inline-flex items-center justify-center min-w-[20px] px-1 h-5 rounded font-bold text-xs text-emerald-700 bg-emerald-50 mr-2 shrink-0 border border-emerald-200/60">{itemII.label}</span>
                        <span className="text-slate-800 font-medium"><MathSpan text={itemII.content} /></span>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        {match.outro && <div className="text-xs text-slate-600 mt-2 font-medium whitespace-pre-wrap"><MathSpan text={match.outro} /></div>}
      </div>
    );
  }

  const parts = text.split(/(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^$]+?\$)/g);
  return (
    <span className={`whitespace-pre-wrap ${className}`}>
      {parts.map((part, idx) => {
        const displayMode = (part.startsWith('$$') && part.endsWith('$$')) || (part.startsWith('\\[') && part.endsWith('\\]'));
        const legacyInline = part.startsWith('\\(') && part.endsWith('\\)');
        if (displayMode || legacyInline || (part.startsWith('$') && part.endsWith('$') && part.length > 2)) {
          const width = displayMode || legacyInline ? 2 : 1;
          const rawMath = part.slice(width, -width);
          try {
            const html = katex.renderToString(rawMath, { throwOnError: false, displayMode });
            return <span key={idx} dangerouslySetInnerHTML={{ __html: html }} className="inline-katex px-0.5" />;
          } catch (e) {
            return <code key={idx} className="text-violet-600 bg-slate-100 px-1 rounded">{part}</code>;
          }
        }
        return <span key={idx}>{part}</span>;
      })}
    </span>
  );
}

export function StagingReviewView() {
  const [summary, setSummary] = useState<any>(null);
  const [questions, setQuestions] = useState<any[]>([]);
  const [pendingReviewIds, setPendingReviewIds] = useState<Record<number, boolean>>({});
  const [focusedStagedId, setFocusedStagedId] = useState<number | null>(null);
  const [reviewer, setReviewer] = useState<'Gaurav' | 'Abhinash'>('Gaurav');
  useEffect(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem('prepfreex_reviewer') : null;
    if (saved === 'Gaurav' || saved === 'Abhinash') setReviewer(saved);
  }, []);
  const switchReviewer = (who: 'Gaurav' | 'Abhinash') => {
    setReviewer(who);
    if (typeof window !== 'undefined') localStorage.setItem('prepfreex_reviewer', who);
  };
  const [manifest, setManifest] = useState<any[]>([]);
  const [filterStatus, setFilterStatus] = useState<string>('ALL');
  const [stagedByFilter, setStagedByFilter] = useState<'ALL' | 'Gaurav' | 'Abhinash'>('ALL');
  const [stagedSubject, setStagedSubject] = useState<string>('ALL');
  const [stagedUnit, setStagedUnit] = useState<string>('ALL');
  const [stagedChapters, setStagedChapters] = useState<Array<{
    subject: string;
    unit_code: string;
    chapter_name: string;
    staged_count: number;
    verified_count: number;
    live_count: number;
  }>>([]);
  const [activeTab, setActiveTab] = useState<'questions' | 'manifest' | 'verified_vault'>('questions');
  const [loading, setLoading] = useState<boolean>(true);
  const [promoting, setPromoting] = useState<boolean>(false);
  const [promoteMsg, setPromoteMsg] = useState<string | null>(null);
  const [extracting, setExtracting] = useState<boolean>(false);
  const [extractMsg, setExtractMsg] = useState<string | null>(null);
  const [expandedReasoning, setExpandedReasoning] = useState<Record<number, boolean>>({});

  // Staged Question Inline Editing & Taxonomy Correction State
  const [editingStagedId, setEditingStagedId] = useState<number | null>(null);
  const [editStagedSubject, setEditStagedSubject] = useState<string>('Physics');
  const [editStagedUnit, setEditStagedUnit] = useState<string>('');
  const [editStagedTopic, setEditStagedTopic] = useState<string>('');
  const [editStagedStem, setEditStagedStem] = useState<string>('');
  const [editStagedOptions, setEditStagedOptions] = useState<string[]>(['', '', '', '']);
  const [editStagedCorrectOption, setEditStagedCorrectOption] = useState<string>('A');
  const [editStagedSolution, setEditStagedSolution] = useState<string>('');
  const [editStagedType, setEditStagedType] = useState<string>('SINGLE_CHOICE');
  const [savingStagedEdit, setSavingStagedEdit] = useState<boolean>(false);
  const [stagedRevealedAnswers, setStagedRevealedAnswers] = useState<Record<number, boolean>>({});
  const [showAllStagedAnswers, setShowAllStagedAnswers] = useState<boolean>(true);
  const [stagedUserAnswers, setStagedUserAnswers] = useState<Record<number, string>>({});
  const [stagedExpandedSolution, setStagedExpandedSolution] = useState<Record<number, boolean>>({});
  const [stagedToast, setStagedToast] = useState<string | null>(null);

  // Verified Questions Vault State (100% Blind Test + Human Checked)
  const [vvQuestions, setVvQuestions] = useState<any[]>([]);
  const [vvTotal, setVvTotal] = useState<number>(0);
  const [vvLoading, setVvLoading] = useState<boolean>(false);
  const [vvSubject, setVvSubject] = useState<string>('ALL');
  const [vvUnit, setVvUnit] = useState<string>('ALL');
  const [vvChapters, setVvChapters] = useState<Array<{
    subject: string;
    unit_code: string;
    chapter_name: string;
    verified_count: number;
    live_count: number;
  }>>([]);
  const [vvMethod, setVvMethod] = useState<string>('ALL');
  const [vvSearch, setVvSearch] = useState<string>('');
  const [vvPage, setVvPage] = useState<number>(0);
  const [vvLimit] = useState<number>(20);
  const [vvSummary, setVvSummary] = useState<any>(null);
  const [vvUserAnswers, setVvUserAnswers] = useState<Record<string, string>>({});
  const [vvExpandedSolution, setVvExpandedSolution] = useState<Record<string, boolean>>({});
  const [vvRevealedAnswers, setVvRevealedAnswers] = useState<Record<string, boolean>>({});
  const [vvDeleteMsg, setVvDeleteMsg] = useState<string | null>(null);

  // Live Database Test & Prune State
  const [dbQuestions, setDbQuestions] = useState<any[]>([]);
  const [dbTotal, setDbTotal] = useState<number>(0);
  const [dbCounts, setDbCounts] = useState<{ unverified: number; verified: number; total: number }>({ unverified: 0, verified: 0, total: 0 });
  const [dbLoading, setDbLoading] = useState<boolean>(false);
  const [dbSubject, setDbSubject] = useState<string>('ALL');
  const [dbUnit, setDbUnit] = useState<string>('ALL');
  const [dbTopic, setDbTopic] = useState<string>('ALL');
  const [dbTaxonomy, setDbTaxonomy] = useState<any[]>([]);
  const [dbVerifiedStatus, setDbVerifiedStatus] = useState<'UNVERIFIED' | 'VERIFIED' | 'ALL'>('UNVERIFIED');
  const [dbSearch, setDbSearch] = useState<string>('');
  const [dbPage, setDbPage] = useState<number>(0);
  const [dbLimit] = useState<number>(20);
  const [dbDeleteMsg, setDbDeleteMsg] = useState<string | null>(null);
  const [dbUserAnswers, setDbUserAnswers] = useState<Record<string, string>>({});
  const [dbExpandedSolution, setDbExpandedSolution] = useState<Record<string, boolean>>({});
  const [dbRevealedAnswers, setDbRevealedAnswers] = useState<Record<string, boolean>>({});

  // Question Inline Editing State
  const [editingUid, setEditingUid] = useState<string | null>(null);
  const [editStem, setEditStem] = useState<string>('');
  const [editOptions, setEditOptions] = useState<string[]>(['', '', '', '']);
  const [editCorrectOption, setEditCorrectOption] = useState<string>('A');
  const [editSolution, setEditSolution] = useState<string>('');
  const [savingEdit, setSavingEdit] = useState<boolean>(false);

  const fetchDbTaxonomy = async (subject = dbSubject) => {
    try {
      let url = `${API_BASE}/api/v1/staging/database-taxonomy`;
      if (subject !== 'ALL') url += `?subject=${encodeURIComponent(subject)}`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        setDbTaxonomy(data.units || []);
      }
    } catch (err) {
      console.error('Failed to load taxonomy:', err);
    }
  };

  const fetchDbQuestions = async (
    page = dbPage, 
    subject = dbSubject, 
    unit = dbUnit, 
    topic = dbTopic, 
    search = dbSearch, 
    vStatus = dbVerifiedStatus
  ) => {
    setDbLoading(true);
    try {
      let url = `${API_BASE}/api/v1/staging/database-questions?limit=${dbLimit}&offset=${page * dbLimit}&verified_status=${vStatus}`;
      if (subject !== 'ALL') url += `&subject=${encodeURIComponent(subject)}`;
      if (unit !== 'ALL') url += `&unit_code=${encodeURIComponent(unit)}`;
      if (topic !== 'ALL') url += `&topic_code=${encodeURIComponent(topic)}`;
      if (search.trim()) url += `&search=${encodeURIComponent(search.trim())}`;

      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        setDbQuestions(data.questions || []);
        setDbTotal(data.total || 0);
        if (data.counts) {
          setDbCounts({
            unverified: Number(data.counts.unverified || 0),
            verified: Number(data.counts.verified || 0),
            total: Number(data.counts.total || 0),
          });
        }
      }
    } catch (err) {
      console.error('Failed to load database questions:', err);
    } finally {
      setDbLoading(false);
    }
  };

  const fetchVerifiedChapters = async (subject = vvSubject, method = vvMethod) => {
    try {
      let chUrl = `${API_BASE}/api/v1/staging/verified-questions/chapters?`;
      if (subject !== 'ALL') chUrl += `&subject=${encodeURIComponent(subject)}`;
      if (method !== 'ALL') chUrl += `&method=${encodeURIComponent(method)}`;
      const res = await fetch(chUrl);
      if (res.ok) {
        const data = await res.json();
        setVvChapters(data.chapters || []);
      }
    } catch (e) {
      console.error('Failed to load verified chapters:', e);
    }
  };

  const fetchVerifiedQuestions = async (page = vvPage, subject = vvSubject, unit = vvUnit, method = vvMethod, search = vvSearch) => {
    setVvLoading(true);
    try {
      let url = `${API_BASE}/api/v1/staging/verified-questions?limit=${vvLimit}&offset=${page * vvLimit}`;
      if (subject !== 'ALL') url += `&subject=${encodeURIComponent(subject)}`;
      if (unit !== 'ALL') url += `&unit_code=${encodeURIComponent(unit)}`;
      if (method !== 'ALL') url += `&method=${encodeURIComponent(method)}`;
      if (search.trim()) url += `&search=${encodeURIComponent(search.trim())}`;

      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        setVvQuestions(data.questions || []);
        setVvTotal(data.total || 0);
      }

      const sumRes = await fetch(`${API_BASE}/api/v1/staging/verified-questions/summary`);
      if (sumRes.ok) {
        setVvSummary(await sumRes.json());
      }
    } catch (err) {
      console.error('Failed to load verified questions:', err);
    } finally {
      setVvLoading(false);
    }
  };

  const handleStartEdit = (q: any) => {
    setEditingUid(q.question_uid);
    setEditStem(q.question_text_latex || '');
    const opts = Array.isArray(q.options) ? q.options : (typeof q.options === 'string' ? JSON.parse(q.options || '[]') : []);
    const optTexts = [0, 1, 2, 3].map(i => {
      const o = opts[i];
      return typeof o === 'string' ? o : (o?.text || '');
    });
    setEditOptions(optTexts);
    setEditCorrectOption((q.correct_option || 'A').trim().toUpperCase());
    setEditSolution(q.solution_text_latex || '');
  };

  const handleSaveEdit = async (question_uid: string) => {
    setSavingEdit(true);
    try {
      const original = dbQuestions.find(q => q.question_uid === question_uid);
      const formattedOptions = optionsWithEditedText(original?.options, editOptions);
      const res = await fetch(`${API_BASE}/api/v1/staging/database-questions/${encodeURIComponent(question_uid)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Reviewer': reviewer },
        body: JSON.stringify({
          question_text_latex: editStem,
          options: formattedOptions,
          correct_option: editCorrectOption,
          solution_text_latex: editSolution
        })
      });
      if (res.ok) {
        const data = await res.json();
        const updated = data.question;
        setDbQuestions(prev => prev.map(q => q.question_uid === question_uid ? { ...q, ...updated } : q));
        setEditingUid(null);
        setDbDeleteMsg(`Question updated successfully and marked as verified.`);
        setTimeout(() => setDbDeleteMsg(null), 5000);
      } else {
        alert('Failed to save question edits.');
      }
    } catch (err) {
      console.error(err);
      alert('Error saving edits.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleStartStagedEdit = (q: any) => {
    setEditingStagedId(q.id);
    let s = 'Physics';
    const subjUpper = (q.subject || '').toUpperCase();
    if (subjUpper.includes('CHEM')) s = 'Chemistry';
    else if (subjUpper.includes('MATH')) s = 'Mathematics';
    else if (subjUpper.includes('PHYS')) s = 'Physics';

    setEditStagedSubject(s);

    const availableChapters = (canonicalTaxonomy as any)[s] || [];
    const matchedCh = availableChapters.find((c: any) => c.unit_code === q.unit_code || c.chapter_name === q.chapter_name);
    const unitCode = matchedCh ? matchedCh.unit_code : (availableChapters[0]?.unit_code || '');
    setEditStagedUnit(unitCode);

    const chTopics = (availableChapters.find((c: any) => c.unit_code === unitCode)?.topics) || [];
    const matchedTop = chTopics.find((t: any) => t.topic_code === q.primary_topic_code);
    const topicCode = matchedTop ? matchedTop.topic_code : (chTopics[0]?.topic_code || '');
    setEditStagedTopic(topicCode);

    setEditStagedStem(q.question_text_latex || '');

    const rawOpts = Array.isArray(q.options) ? q.options : (typeof q.options === 'string' ? JSON.parse(q.options || '[]') : []);
    const optsArray = rawOpts.map((o: any) => typeof o === 'string' ? o : (o.text || ''));
    while (optsArray.length < 4) optsArray.push('');
    setEditStagedOptions(optsArray.slice(0, 4));

    const qTypeRaw = q.question_type || 'SINGLE_CHOICE';
    const isNum = qTypeRaw === 'NUMERICAL' || qTypeRaw === 'INTEGER' || qTypeRaw === 'INTEGER_ANSWER' || qTypeRaw === 'FILL_IN_THE_BLANK' || (q.numerical_target !== null && q.numerical_target !== undefined && (!rawOpts || rawOpts.length === 0));
    const qType = isNum ? 'NUMERICAL' : 'SINGLE_CHOICE';
    setEditStagedType(qType);
    if (qType === 'NUMERICAL') {
      setEditStagedCorrectOption(
        q.numerical_target !== null && q.numerical_target !== undefined
          ? String(q.numerical_target)
          : (q.correct_option || '')
      );
    } else {
      setEditStagedCorrectOption(q.correct_option || 'A');
    }
    setEditStagedSolution(q.solution_text_latex || '');
  };

  const handleSaveStagedEdit = async (qid: number, autoApprove = false) => {
    setSavingStagedEdit(true);
    try {
      const chapters = (canonicalTaxonomy as any)[editStagedSubject] || [];
      const selectedChapter = chapters.find((c: any) => c.unit_code === editStagedUnit);
      const selectedTopic = selectedChapter?.topics?.find((t: any) => t.topic_code === editStagedTopic);

      const isNumerical = editStagedType === 'NUMERICAL';
      const parsedNum = Number(String(editStagedCorrectOption).trim());
      const payload = {
        subject: editStagedSubject.toUpperCase(),
        unit_code: editStagedUnit,
        chapter_name: selectedChapter?.chapter_name || editStagedUnit,
        primary_topic_code: editStagedTopic,
        topic_name: selectedTopic?.topic_name || '',
        question_type: editStagedType,
        question_text_latex: editStagedStem,
        options: isNumerical
          ? []
          : optionsWithEditedText(questions.find(q => q.id === qid)?.options, editStagedOptions),
        correct_option: isNumerical ? null : editStagedCorrectOption,
        numerical_target: isNumerical && !Number.isNaN(parsedNum) ? parsedNum : null,
        solution_text_latex: editStagedSolution,
        review_status: autoApprove ? 'APPROVED' : undefined
      };

      const res = await fetch(`${API_BASE}/api/v1/staging/questions/${qid}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Reviewer': reviewer },
        body: JSON.stringify(payload)
      });

      if (res.ok) {
        const data = await res.json();
        setQuestions(prev => prev.map(q => q.id === qid ? { ...q, ...data.question } : q));
        setEditingStagedId(null);
        setStagedToast(`Question #${qid} updated with corrected taxonomy (${payload.subject} · ${payload.chapter_name} · ${payload.primary_topic_code})!`);
        setTimeout(() => setStagedToast(null), 6000);
      } else {
        const err = await res.json().catch(() => ({}));
        alert(`Failed to save edit: ${err.detail || 'Server error'}`);
      }
    } catch (err: any) {
      alert(`Error updating question: ${err.message || 'Network error'}`);
    } finally {
      setSavingStagedEdit(false);
    }
  };

  const handleVerifyDbQuestion = async (question_uid: string, qid: number) => {
    try {
      const res = await fetch(`${API_BASE}/api/v1/staging/database-questions/${encodeURIComponent(question_uid)}/verify`, {
        method: 'POST'
      });
      if (res.ok) {
        if (dbVerifiedStatus === 'UNVERIFIED') {
          // Immediately hide verified question so it is never seen again in this unverified test review queue
          setDbQuestions(prev => prev.filter(q => q.question_uid !== question_uid));
          setDbTotal(prev => Math.max(0, prev - 1));
        } else {
          setDbQuestions(prev => prev.map(q => q.question_uid === question_uid ? { ...q, academic_status: 'HUMAN_VERIFIED' } : q));
        }
        setDbCounts(prev => ({
          ...prev,
          unverified: Math.max(0, prev.unverified - 1),
          verified: prev.verified + 1
        }));
        setDbDeleteMsg(`Question #${qid} verified and cleared from review queue!`);
        setTimeout(() => setDbDeleteMsg(null), 5000);
      } else {
        const errJson = await res.json().catch(() => ({}));
        setDbDeleteMsg(`Verification failed: ${errJson.detail || 'Server error'}`);
        setTimeout(() => setDbDeleteMsg(null), 5000);
      }
    } catch (err: any) {
      console.error(err);
      setDbDeleteMsg(`Verification error: ${err?.message || 'Could not connect to backend'}`);
      setTimeout(() => setDbDeleteMsg(null), 5000);
    }
  };

  const handleRemoveDbQuestion = async (question_uid: string, qid: number) => {
    if (!window.confirm(`Are you sure you want to remove Question #${qid} from the live database?\n\nThis will immediately eliminate it from all tests and assessments.`)) {
      return;
    }

    try {
      const res = await fetch(`${API_BASE}/api/v1/staging/database-questions/${encodeURIComponent(question_uid)}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        setDbQuestions(prev => prev.filter(q => q.question_uid !== question_uid));
        setDbTotal(prev => Math.max(0, prev - 1));
        setDbDeleteMsg(`Question #${qid} (${question_uid.slice(0, 16)}...) was permanently removed from the active database.`);
        setTimeout(() => setDbDeleteMsg(null), 6000);
      } else {
        alert('Failed to remove question from database.');
      }
    } catch (err) {
      console.error('Failed to remove question:', err);
      alert('Network error while attempting to remove question.');
    }
  };

  const handleRemoveVerifiedQuestion = async (question_uid: string, qid: number) => {
    if (!window.confirm(`Are you sure you want to remove Question #${qid} from the 100% Verified Vault?\n\nThis will remove it from the vault and quarantine it from all active assessments.`)) {
      return;
    }

    try {
      const res = await fetch(`${API_BASE}/api/v1/staging/verified-questions/${encodeURIComponent(question_uid)}`, {
        method: 'DELETE'
      });
      if (res.ok) {
        setVvQuestions(prev => prev.filter(q => q.question_uid !== question_uid));
        setVvTotal(prev => Math.max(0, prev - 1));
        setVvDeleteMsg(`Question #${qid} (${question_uid.slice(0, 16)}...) was permanently removed from the Verified Vault and quarantined.`);
        setTimeout(() => setVvDeleteMsg(null), 6000);

        // Refresh stats
        const sumRes = await fetch(`${API_BASE}/api/v1/staging/verified-questions/summary`);
        if (sumRes.ok) setVvSummary(await sumRes.json());
      } else {
        alert('Failed to remove question from verified vault.');
      }
    } catch (err) {
      console.error('Failed to remove question:', err);
      alert('Network error while attempting to remove question.');
    }
  };

  const handleExtractNext = async (pdfPath?: string) => {
    setExtracting(true);
    setExtractMsg(null);
    try {
      const res = await fetch(`${API_BASE}/api/v1/staging/ingest-next`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Reviewer': reviewer },
        body: JSON.stringify(pdfPath ? { pdf_path: pdfPath, max_pages: 2 } : { max_pages: 2 })
      });
      if (res.ok) {
        const data = await res.json();
        setExtractMsg(data.message || 'Extracted new questions successfully.');
        setActiveTab('questions');
        fetchData();
      } else {
        const err = await res.json();
        setExtractMsg(err.detail || 'Failed to extract questions.');
      }
    } catch (err) {
      setExtractMsg('Network error while running extraction pipeline.');
    } finally {
      setExtracting(false);
    }
  };

  const fetchStagedChapters = async () => {
    try {
      let chUrl = `${API_BASE}/api/v1/staging/chapters?`;
      if (stagedSubject !== 'ALL') chUrl += `&subject=${encodeURIComponent(stagedSubject)}`;
      if (filterStatus === 'VERIFIED_ONLY') {
        chUrl += '&review_status=VERIFIED';
      } else if (filterStatus !== 'ALL') {
        chUrl += `&review_status=${encodeURIComponent(filterStatus)}`;
      }
      const res = await fetch(chUrl);
      if (res.ok) {
        const data = await res.json();
        setStagedChapters(data.chapters || []);
      }
    } catch (e) {
      console.error('Failed to fetch chapters:', e);
    }
  };

  const fetchData = async () => {
    setLoading(true);
    try {
      const sumRes = await fetch(`${API_BASE}/api/v1/staging/summary`);
      if (sumRes.ok) setSummary(await sumRes.json());

      const vvSumRes = await fetch(`${API_BASE}/api/v1/staging/verified-questions/summary`);
      if (vvSumRes.ok) {
        const vvSumData = await vvSumRes.json();
        setVvSummary(vvSumData);
        if (typeof vvSumData.total_verified === 'number') {
          setVvTotal(vvSumData.total_verified);
        }
      }

      let qUrl = `${API_BASE}/api/v1/staging/questions?limit=100`;
      if (filterStatus === 'VERIFIED_ONLY') {
        qUrl += '&review_status=VERIFIED';
      } else if (filterStatus !== 'ALL') {
        qUrl += `&review_status=${encodeURIComponent(filterStatus)}`;
      }
      if (stagedSubject !== 'ALL') qUrl += `&subject=${encodeURIComponent(stagedSubject)}`;
      if (stagedUnit !== 'ALL') qUrl += `&unit_code=${encodeURIComponent(stagedUnit)}`;
      if (stagedByFilter !== 'ALL') qUrl += `&staged_by=${encodeURIComponent(stagedByFilter)}`;
      const qRes = await fetch(qUrl);
      if (qRes.ok) {
        const qData = await qRes.json();
        setQuestions(qData.questions || []);
      }

      const mRes = await fetch(`${API_BASE}/api/v1/staging/manifest?limit=50`);
      if (mRes.ok) {
        const mData = await mRes.json();
        setManifest(mData.pdfs || []);
      }
    } catch (err) {
      console.error('Failed to load staging data:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, [filterStatus, stagedSubject, stagedUnit, stagedByFilter]);

  useEffect(() => {
    fetchStagedChapters();
  }, [filterStatus, stagedSubject]);

  useEffect(() => {
    if (activeTab === 'verified_vault') {
      fetchVerifiedQuestions(vvPage, vvSubject, vvUnit, vvMethod, vvSearch);
    }
  }, [activeTab, vvPage, vvSubject, vvUnit, vvMethod]);

  useEffect(() => {
    if (activeTab === 'verified_vault') {
      fetchVerifiedChapters(vvSubject, vvMethod);
    }
  }, [activeTab, vvSubject, vvMethod]);

  const applyReviewAction = async (qid: number, targetStatus: 'APPROVED' | 'REJECTED') => {
    if (pendingReviewIds[qid]) return;
    const prevQuestion = questions.find(q => q.id === qid);
    const prevStatus = prevQuestion?.review_status;
    const action = targetStatus === 'APPROVED' ? 'approve' : 'reject';
    const statKeyMap: Record<string, string> = {
      PENDING_REVIEW: 'pending_review',
      APPROVED: 'approved',
      REJECTED: 'rejected',
    };

    // Optimistic UI update so Approve/Reject feels instant
    setPendingReviewIds(prev => ({ ...prev, [qid]: true }));
    setQuestions(prev => prev.map(q => q.id === qid ? { ...q, review_status: targetStatus, reviewed_by: reviewer } : q));
    if (prevStatus && prevStatus !== targetStatus) {
      setSummary((prev: any) => {
        if (!prev?.questions) return prev;
        const nextQ = { ...prev.questions };
        const fromKey = statKeyMap[prevStatus];
        const toKey = statKeyMap[targetStatus];
        if (fromKey) nextQ[fromKey] = Math.max(0, (nextQ[fromKey] || 0) - 1);
        if (toKey) nextQ[toKey] = (nextQ[toKey] || 0) + 1;
        return { ...prev, questions: nextQ };
      });
    }

    const rollback = () => {
      if (prevQuestion) {
        setQuestions(prev => prev.map(q => q.id === qid ? prevQuestion : q));
      }
      if (prevStatus && prevStatus !== targetStatus) {
        setSummary((prev: any) => {
          if (!prev?.questions) return prev;
          const nextQ = { ...prev.questions };
          const fromKey = statKeyMap[prevStatus];
          const toKey = statKeyMap[targetStatus];
          if (fromKey) nextQ[fromKey] = (nextQ[fromKey] || 0) + 1;
          if (toKey) nextQ[toKey] = Math.max(0, (nextQ[toKey] || 0) - 1);
          return { ...prev, questions: nextQ };
        });
      }
    };

    try {
      const res = await fetch(`${API_BASE}/api/v1/staging/questions/${qid}/${action}`, {
        method: 'POST',
        headers: { 'X-Reviewer': reviewer },
      });
      if (res.status === 409) {
        rollback();
        const err = await res.json().catch(() => ({}));
        alert(err.detail || 'Claimed by another reviewer.');
        return;
      }
      if (!res.ok) {
        rollback();
        const err = await res.json().catch(() => ({}));
        alert(err.detail || `Failed to ${action} question.`);
      }
    } catch (err) {
      rollback();
      console.error(err);
    } finally {
      setPendingReviewIds(prev => {
        const next = { ...prev };
        delete next[qid];
        return next;
      });
    }
  };

  const handleApprove = (qid: number) => applyReviewAction(qid, 'APPROVED');

  const handleReject = (qid: number) => applyReviewAction(qid, 'REJECTED');

  const scrollToStagedCard = (id: number) => {
    setTimeout(() => {
      const el = document.querySelector(`[data-staged-id="${id}"]`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 30);
  };

  useEffect(() => {
    if (questions.length === 0) {
      setFocusedStagedId(null);
      return;
    }
    if (focusedStagedId !== null && questions.some(q => q.id === focusedStagedId)) return;
    const firstPending = questions.find(q => q.review_status === 'PENDING_REVIEW') || questions[0];
    setFocusedStagedId(firstPending.id);
  }, [questions, focusedStagedId]);

  useEffect(() => {
    if (activeTab !== 'questions') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
      if (questions.length === 0) return;

      const key = e.key.toLowerCase();
      if (!['a', 'r', 'd', 'e', 'j', 'k', 'arrowdown', 'arrowup'].includes(key)) return;

      const idx = Math.max(0, questions.findIndex(q => q.id === focusedStagedId));
      const cur = questions[idx];
      if (!cur) return;

      if (key === 'j' || key === 'arrowdown') {
        e.preventDefault();
        const next = questions[Math.min(questions.length - 1, idx + 1)];
        if (next) { setFocusedStagedId(next.id); scrollToStagedCard(next.id); }
      } else if (key === 'k' || key === 'arrowup') {
        e.preventDefault();
        const prev = questions[Math.max(0, idx - 1)];
        if (prev) { setFocusedStagedId(prev.id); scrollToStagedCard(prev.id); }
      } else if (key === 'e') {
        e.preventDefault();
        if (editingStagedId === cur.id) setEditingStagedId(null);
        else handleStartStagedEdit(cur);
      } else if (key === 'a') {
        if (cur.review_status === 'APPROVED' || cur.review_status === 'PROMOTED' || pendingReviewIds[cur.id]) return;
        e.preventDefault();
        handleApprove(cur.id);
        const next = questions[idx + 1];
        if (next) { setFocusedStagedId(next.id); scrollToStagedCard(next.id); }
      } else if (key === 'r' || key === 'd') {
        if (cur.review_status === 'REJECTED' || cur.review_status === 'PROMOTED' || pendingReviewIds[cur.id]) return;
        e.preventDefault();
        handleReject(cur.id);
        const next = questions[idx + 1];
        if (next) { setFocusedStagedId(next.id); scrollToStagedCard(next.id); }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, questions, focusedStagedId, editingStagedId, pendingReviewIds, reviewer]);

  const handleSelectAnswer = async (qid: number, optLabel: string) => {
    try {
      const res = await fetch(`${API_BASE}/api/v1/staging/questions/${qid}/answer`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Reviewer': reviewer },
        body: JSON.stringify({ correct_option: optLabel, auto_approve: true })
      });
      if (res.ok) {
        const data = await res.json();
        const updated = data.question;
        setQuestions(prev => prev.map(q => q.id === qid ? {
          ...q,
          correct_option: updated.correct_option,
          solver_status: updated.solver_status,
          review_status: updated.review_status
        } : q));
        fetchData();
      }
    } catch (err) {
      console.error('Failed to update answer:', err);
    }
  };

  const handlePromoteAll = async () => {
    setPromoting(true);
    setPromoteMsg(null);
    try {
      const res = await fetch(`${API_BASE}/api/v1/staging/promote`, {
        method: 'POST',
        headers: { 'X-Reviewer': reviewer },
      });
      if (res.ok) {
        const data = await res.json();
        const extra = data.skipped_count ? ` (${data.skipped_count} skipped — check shuffle-unsafe solutions)` : '';
        setPromoteMsg((data.message || `Promoted ${data.promoted_count} questions.`) + extra);
        fetchData();
      } else {
        const err = await res.json().catch(() => ({}));
        setPromoteMsg(`Promote failed (${res.status}): ${err.detail || 'Server error'}`);
      }
    } catch (err) {
      setPromoteMsg('Failed to promote questions.');
    } finally {
      setPromoting(false);
    }
  };

  const toggleReasoning = (id: number) => {
    setExpandedReasoning(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const qStats = summary?.questions || {};
  const mStats = summary?.manifest || {};

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-16">
      {/* HEADER & SUMMARY METRICS */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 flex items-center gap-2">
            <Layers className="h-6 w-6 text-indigo-600" />
            Safe Question Ingestion & Staging Review
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Air-gapped verification staging area. Guardrail validation, 3-tier taxonomy, and Blind Solver parity before live database promotion.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg border border-slate-200 text-xs font-semibold">
            <span className="text-slate-500 px-1.5">Reviewer:</span>
            {(['Gaurav', 'Abhinash'] as const).map(who => (
              <button
                key={who}
                onClick={() => switchReviewer(who)}
                className={`px-2.5 py-1 rounded-md cursor-pointer transition-all ${
                  reviewer === who ? 'bg-indigo-600 text-white shadow-2xs' : 'text-slate-600 hover:bg-white'
                }`}
              >
                {who}
              </button>
            ))}
          </div>
          <button
            onClick={() => handleExtractNext()}
            disabled={extracting}
            className="flex items-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-violet-600 rounded-lg hover:bg-violet-700 disabled:opacity-50 transition-all shadow-xs cursor-pointer"
          >
            <Zap className={`h-4 w-4 ${extracting ? 'animate-bounce text-amber-300' : ''}`} />
            {extracting ? 'Extracting & Verifying PDF...' : 'Extract Next Questions from PDF'}
          </button>
          <button
            onClick={fetchData}
            disabled={loading}
            className="flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors shadow-2xs cursor-pointer"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            onClick={handlePromoteAll}
            disabled={promoting || (qStats.approved || 0) === 0}
            className="flex items-center gap-1.5 px-4 py-2 text-sm font-semibold text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 disabled:opacity-50 transition-all shadow-xs cursor-pointer"
          >
            <ArrowUpRight className="h-4 w-4" />
            {promoting ? 'Promoting...' : `Promote ${qStats.approved || 0} Approved to Live`}
          </button>
        </div>
      </div>

      {extractMsg && (
        <div className="p-4 bg-violet-50 border border-violet-200 text-violet-900 rounded-xl flex items-center justify-between text-sm shadow-2xs">
          <span className="flex items-center gap-2">
            <Zap className="h-4 w-4 text-violet-600 shrink-0" />
            {extractMsg}
          </span>
          <button onClick={() => setExtractMsg(null)} className="text-violet-600 hover:text-violet-900 cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {promoteMsg && (
        <div className="p-4 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl flex items-center justify-between text-sm">
          <span>{promoteMsg}</span>
          <button onClick={() => setPromoteMsg(null)} className="text-emerald-600 hover:text-emerald-900">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* KPI METRIC CARDS */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="bg-white p-4 rounded-xl border border-slate-200/80 shadow-2xs">
          <div className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Total Staged</div>
          <div className="text-2xl font-bold text-slate-900 mt-1">{qStats.total_staged || 0}</div>
          <div className="text-xs text-slate-400 mt-1">Across all PDFs</div>
        </div>
        <div className="bg-white p-4 rounded-xl border border-emerald-200/80 bg-emerald-50/20 shadow-2xs">
          <div className="text-xs font-semibold text-emerald-700 uppercase tracking-wider">Approved</div>
          <div className="text-2xl font-bold text-emerald-600 mt-1">{qStats.approved || 0}</div>
          <div className="text-xs text-emerald-600/80 mt-1">Parity Verified</div>
        </div>
        <div className="bg-white p-4 rounded-xl border border-amber-200/80 bg-amber-50/20 shadow-2xs">
          <div className="text-xs font-semibold text-amber-700 uppercase tracking-wider">Pending Review</div>
          <div className="text-2xl font-bold text-amber-600 mt-1">{qStats.pending_review || 0}</div>
          <div className="text-xs text-amber-600/80 mt-1">Needs human check</div>
        </div>
        <div className="bg-white p-4 rounded-xl border border-red-200/80 bg-red-50/20 shadow-2xs">
          <div className="text-xs font-semibold text-red-700 uppercase tracking-wider">Rejected</div>
          <div className="text-2xl font-bold text-red-600 mt-1">{qStats.rejected || 0}</div>
          <div className="text-xs text-red-600/80 mt-1">Guardrail violations</div>
        </div>
        <div className="bg-white p-4 rounded-xl border border-indigo-200/80 bg-indigo-50/20 shadow-2xs">
          <div className="text-xs font-semibold text-indigo-700 uppercase tracking-wider">Promoted Live</div>
          <div className="text-2xl font-bold text-indigo-600 mt-1">{qStats.promoted || 0}</div>
          <div className="text-xs text-indigo-600/80 mt-1">In active DB</div>
        </div>
        <div className="bg-white p-4 rounded-xl border border-purple-200/80 bg-purple-50/20 shadow-2xs">
          <div className="text-xs font-semibold text-purple-700 uppercase tracking-wider">Tokens Used</div>
          <div className="text-xl font-bold text-purple-600 mt-1">
            {Number(qStats.total_tokens_used || 0).toLocaleString()}
          </div>
          <div className="text-xs text-purple-600/80 mt-1">Qwen + Solver tokens</div>
        </div>
      </div>

      {/* NAVIGATION TABS */}
      <div className="flex border-b border-slate-200">
        <button
          onClick={() => setActiveTab('questions')}
          className={`px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors cursor-pointer ${
            activeTab === 'questions' ? 'border-indigo-600 text-indigo-600 font-bold' : 'border-transparent text-slate-500 hover:text-slate-800'
          }`}
        >
          Staged Questions ({questions.length})
        </button>
        <button
          onClick={() => setActiveTab('manifest')}
          className={`px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors cursor-pointer ${
            activeTab === 'manifest' ? 'border-indigo-600 text-indigo-600 font-bold' : 'border-transparent text-slate-500 hover:text-slate-800'
          }`}
        >
          PDF Ingestion Tracker ({mStats.completed_pdfs || 0} / {mStats.total_pdfs || 0} Completed)
        </button>
        <button
          onClick={() => { setActiveTab('verified_vault'); setVvPage(0); fetchVerifiedQuestions(0, vvSubject, vvMethod, vvSearch); }}
          className={`px-4 py-2.5 text-sm font-semibold border-b-2 transition-colors cursor-pointer flex items-center gap-2 ${
            activeTab === 'verified_vault' ? 'border-emerald-600 text-emerald-700 bg-emerald-50/50 font-bold' : 'border-transparent text-slate-500 hover:text-slate-800'
          }`}
        >
          <Award className="h-4 w-4 text-emerald-600" />
          ✨ 100% Verified Questions Vault ({vvSummary?.total_verified ?? vvTotal})
        </button>
      </div>

      {/* TAB CONTENT */}
      {activeTab === 'questions' ? (
        <div className="space-y-4">
          {/* TOAST ALERT */}
          {stagedToast && (
            <div className="p-3 bg-emerald-50 border border-emerald-300 rounded-xl text-xs font-semibold text-emerald-800 flex items-center justify-between shadow-xs">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                <span>{stagedToast}</span>
              </div>
              <button onClick={() => setStagedToast(null)} className="text-emerald-600 hover:text-emerald-900 cursor-pointer">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* SUBJECT & STATUS FILTER CONTROLS */}
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs space-y-3">
            {/* SUBJECT BUTTONS */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500 mr-1 flex items-center gap-1.5">
                  <Filter className="h-3.5 w-3.5 text-slate-400" />
                  Subject:
                </span>
                
                {/* ALL BUTTON */}
                <button
                  onClick={() => { setStagedSubject('ALL'); setStagedUnit('ALL'); }}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                    stagedSubject === 'ALL'
                      ? 'bg-slate-900 text-white shadow-xs'
                      : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200'
                  }`}
                >
                  <span>📚 ALL</span>
                  <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${stagedSubject === 'ALL' ? 'bg-slate-700 text-slate-100' : 'bg-white text-slate-600 border border-slate-200'}`}>
                    {summary?.questions?.total_staged ?? 3468}
                  </span>
                </button>

                {/* MATHEMATICS BUTTON */}
                <button
                  onClick={() => { setStagedSubject('MATHEMATICS'); setStagedUnit('ALL'); }}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                    stagedSubject === 'MATHEMATICS'
                      ? 'bg-amber-600 text-white shadow-xs ring-2 ring-amber-300'
                      : 'bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200'
                  }`}
                >
                  <span>📐 MATHEMATICS</span>
                  <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${stagedSubject === 'MATHEMATICS' ? 'bg-amber-700 text-white' : 'bg-white text-amber-800 border border-amber-200'}`}>
                    {summary?.questions?.maths_count ?? 1198}
                  </span>
                </button>

                {/* PHYSICS BUTTON */}
                <button
                  onClick={() => { setStagedSubject('PHYSICS'); setStagedUnit('ALL'); }}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                    stagedSubject === 'PHYSICS'
                      ? 'bg-violet-600 text-white shadow-xs ring-2 ring-violet-300'
                      : 'bg-violet-50 hover:bg-violet-100 text-violet-900 border border-violet-200'
                  }`}
                >
                  <span>⚛️ PHYSICS</span>
                  <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${stagedSubject === 'PHYSICS' ? 'bg-violet-700 text-white' : 'bg-white text-violet-800 border border-violet-200'}`}>
                    {summary?.questions?.physics_count ?? 930}
                  </span>
                </button>

                {/* CHEMISTRY BUTTON */}
                <button
                  onClick={() => { setStagedSubject('CHEMISTRY'); setStagedUnit('ALL'); }}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                    stagedSubject === 'CHEMISTRY'
                      ? 'bg-teal-600 text-white shadow-xs ring-2 ring-teal-300'
                      : 'bg-teal-50 hover:bg-teal-100 text-teal-900 border border-teal-200'
                  }`}
                >
                  <span>🧪 CHEMISTRY</span>
                  <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${stagedSubject === 'CHEMISTRY' ? 'bg-teal-700 text-white' : 'bg-white text-teal-800 border border-teal-200'}`}>
                    {summary?.questions?.chemistry_count ?? 1340}
                  </span>
                </button>
              </div>

              <div className="text-xs text-slate-500 font-medium">
                Showing <strong className="text-slate-800">{questions.length}</strong> questions
              </div>
            </div>

            {/* CHAPTER / UNIT SELECTOR ROW */}
            <div className="pt-2.5 border-t border-slate-100 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[280px]">
                  <span className="text-slate-500 font-bold uppercase tracking-wider flex items-center gap-1.5 shrink-0">
                    <BookOpen className="h-3.5 w-3.5 text-indigo-500" />
                    Chapter / Unit:
                  </span>

                  <div className="relative flex-1 max-w-xl">
                    <select
                      value={stagedUnit}
                      onChange={(e) => setStagedUnit(e.target.value)}
                      className="w-full bg-white border border-slate-300 hover:border-indigo-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 rounded-lg px-3 py-1.5 text-xs text-slate-800 font-medium transition-all cursor-pointer shadow-2xs appearance-none pr-8"
                    >
                      <option value="ALL">
                        📚 ALL DEFICIT CHAPTERS ({stagedChapters.reduce((acc, c) => acc + (Number(c.staged_count) || 0), 0)} Candidates to Review · {stagedChapters.reduce((acc, c) => acc + (Number(c.verified_count) || 0), 0)} Already Verified)
                      </option>
                      {stagedChapters.map((ch) => (
                        <option key={ch.unit_code} value={ch.unit_code}>
                          {ch.chapter_name} ({ch.unit_code}) — Verified: {ch.verified_count ?? 0}/20 • {ch.staged_count} new to review
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="h-3.5 w-3.5 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>

                  {stagedUnit !== 'ALL' && (
                    <button
                      onClick={() => setStagedUnit('ALL')}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition-colors cursor-pointer border border-slate-200"
                      title="Clear chapter filter"
                    >
                      <X className="h-3.5 w-3.5 text-slate-500" />
                      Clear Filter
                    </button>
                  )}
                </div>

                {/* Active Chapter Details Pill */}
                {stagedUnit !== 'ALL' && (() => {
                  const activeCh = stagedChapters.find(c => c.unit_code === stagedUnit);
                  if (!activeCh) return null;
                  return (
                    <div className="flex items-center gap-2 bg-indigo-50/90 border border-indigo-200 text-indigo-900 px-3 py-1 rounded-lg text-xs shrink-0 shadow-2xs">
                      <span className="font-bold text-indigo-950 max-w-[220px] truncate" title={activeCh.chapter_name}>
                        {activeCh.chapter_name}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-indigo-200 text-indigo-800 text-[10px] font-mono font-bold">
                        {activeCh.unit_code}
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300 text-[11px] font-bold flex items-center gap-1 shadow-2xs">
                        🛡️ {activeCh.verified_count ?? 0} verified
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-white text-indigo-700 border border-indigo-200 text-[11px] font-semibold">
                        📦 {activeCh.staged_count} staged
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[11px] font-bold flex items-center gap-1 shadow-2xs">
                        <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse"></span>
                        {activeCh.live_count} live in DB
                      </span>
                    </div>
                  );
                })()}
              </div>

              {/* Quick Top Chapters Chips */}
              {stagedChapters.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-slate-400 font-semibold text-[10px] uppercase tracking-wider mr-0.5">Top Units:</span>
                  {stagedChapters.slice(0, 5).map(ch => (
                    <button
                      key={ch.unit_code}
                      onClick={() => setStagedUnit(stagedUnit === ch.unit_code ? 'ALL' : ch.unit_code)}
                      className={`px-2 py-0.5 rounded-md font-medium transition-all cursor-pointer flex items-center gap-1.5 ${
                        stagedUnit === ch.unit_code
                          ? 'bg-indigo-600 text-white shadow-2xs'
                          : 'bg-white border border-slate-200 text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/50'
                      }`}
                    >
                      <span className="truncate max-w-[130px]">{ch.chapter_name}</span>
                      <span className={`px-1.5 py-0.2 rounded text-[9px] font-mono font-bold ${stagedUnit === ch.unit_code ? 'bg-emerald-700 text-white' : 'bg-emerald-50 text-emerald-800 border border-emerald-200'}`}>
                        {ch.verified_count ?? 0} verified
                      </span>
                      <span className={`px-1 py-0.2 rounded text-[9px] font-mono font-bold ${stagedUnit === ch.unit_code ? 'bg-indigo-800 text-indigo-100' : 'bg-slate-100 text-slate-600'}`}>
                        {ch.live_count} live
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* STATUS FILTER ROW */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-slate-100 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-slate-400 font-semibold mr-1">Review Status:</span>
                {[
                  { id: 'ALL', label: 'ALL CANDIDATES' },
                  { id: 'PENDING_REVIEW', label: '⏳ NEEDS REVIEW' },
                  { id: 'APPROVED', label: '✓ APPROVED' },
                  { id: 'REJECTED', label: '✕ REJECTED' },
                ].map(({ id, label }) => (
                  <button
                    key={id}
                    onClick={() => setFilterStatus(id)}
                    className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                      filterStatus === id 
                        ? 'bg-indigo-600 text-white shadow-2xs' 
                        : 'bg-slate-50 border border-slate-200 text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {label}
                  </button>
                ))}
                <span className="text-slate-400 font-semibold ml-2 mr-1">Staged By:</span>
                {(['ALL', 'Gaurav', 'Abhinash'] as const).map((who) => (
                  <button
                    key={who}
                    onClick={() => setStagedByFilter(who)}
                    className={`px-2.5 py-1 rounded-md font-medium transition-colors cursor-pointer ${
                      stagedByFilter === who
                        ? 'bg-slate-900 text-white shadow-2xs'
                        : 'bg-slate-50 border border-slate-200 text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {who}
                  </button>
                ))}
              </div>

              <button
                onClick={() => setShowAllStagedAnswers(prev => !prev)}
                className={`flex items-center gap-1.5 px-3 py-1 rounded-md font-semibold border transition-colors cursor-pointer ${
                  showAllStagedAnswers
                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                    : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                }`}
              >
                <Eye className="h-3.5 w-3.5" />
                {showAllStagedAnswers ? 'Answer Keys Visible' : 'Answer Keys Hidden'}
              </button>
            </div>
          </div>

          {/* QUESTIONS LIST */}
          {questions.length === 0 ? (
            <div className="p-12 text-center bg-white rounded-xl border border-slate-200">
              <Layers className="h-10 w-10 text-slate-300 mx-auto mb-3" />
              <div className="text-base font-semibold text-slate-700">No staged questions found</div>
              <p className="text-xs text-slate-500 mt-1">
                Run <code className="bg-slate-100 px-1 py-0.5 rounded">python -m scripts.safe_ingest --next-pending</code> in your terminal to ingest from the next pending PDF.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium text-slate-600 bg-indigo-50/70 border border-indigo-200 rounded-lg px-3 py-1.5">
                <span className="font-bold text-indigo-800">Keyboard Shortcuts:</span>
                <span><kbd className="px-1.5 py-0.5 bg-white border border-slate-300 rounded font-mono text-[10px]">A</kbd> Approve</span>
                <span><kbd className="px-1.5 py-0.5 bg-white border border-slate-300 rounded font-mono text-[10px]">R</kbd> / <kbd className="px-1.5 py-0.5 bg-white border border-slate-300 rounded font-mono text-[10px]">D</kbd> Reject</span>
                <span><kbd className="px-1.5 py-0.5 bg-white border border-slate-300 rounded font-mono text-[10px]">E</kbd> Edit</span>
                <span><kbd className="px-1.5 py-0.5 bg-white border border-slate-300 rounded font-mono text-[10px]">J</kbd>/<kbd className="px-1.5 py-0.5 bg-white border border-slate-300 rounded font-mono text-[10px]">↓</kbd> Next</span>
                <span><kbd className="px-1.5 py-0.5 bg-white border border-slate-300 rounded font-mono text-[10px]">K</kbd>/<kbd className="px-1.5 py-0.5 bg-white border border-slate-300 rounded font-mono text-[10px]">↑</kbd> Prev</span>
              </div>
              {questions.map((q, idx) => {
                const opts = Array.isArray(q.options) ? q.options : (typeof q.options === 'string' ? JSON.parse(q.options || '[]') : []);
                const notes = Array.isArray(q.guardrail_notes) ? q.guardrail_notes : (typeof q.guardrail_notes === 'string' ? JSON.parse(q.guardrail_notes || '[]') : []);
                const hasDiscrepancy = q.solver_status === 'DISCREPANCY';
                const isApproved = q.review_status === 'APPROVED';
                const isRejected = q.review_status === 'REJECTED';
                const isPromoted = q.review_status === 'PROMOTED';
                const isEditingThis = editingStagedId === q.id;
                const isFocused = focusedStagedId === q.id;

                const sUpper = (q.subject || '').toUpperCase();
                const isChem = sUpper.includes('CHEM');
                const isPhys = sUpper.includes('PHYS');
                const isMath = sUpper.includes('MATH');

                const subjectBadgeClass = isChem 
                  ? 'bg-cyan-50 text-cyan-800 border-cyan-200' 
                  : isPhys 
                  ? 'bg-violet-50 text-violet-800 border-violet-200' 
                  : isMath 
                  ? 'bg-amber-50 text-amber-900 border-amber-200' 
                  : 'bg-indigo-50 text-indigo-700 border-indigo-200';

                return (
                  <div
                    key={q.id}
                    data-staged-id={q.id}
                    onClick={() => setFocusedStagedId(q.id)}
                    className={`bg-white rounded-xl border shadow-2xs p-5 transition-all ${
                      isFocused ? 'border-indigo-500 ring-2 ring-indigo-200' : 'border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    {/* CARD HEADER */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 mb-3">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-mono font-bold text-slate-700 bg-slate-100 px-2 py-0.5 rounded">
                          #{q.id}
                        </span>
                        <span className={`px-2 py-0.5 font-bold uppercase rounded border ${subjectBadgeClass}`}>
                          {q.subject || 'UNASSIGNED'}
                        </span>
                        <span className="px-2.5 py-0.5 bg-slate-100 text-slate-900 font-semibold rounded border border-slate-200">
                          {q.chapter_name || q.unit_code}
                        </span>
                        {q.topic_name && (
                          <span className="px-2 py-0.5 bg-indigo-50/70 text-indigo-800 font-medium text-[11px] rounded border border-indigo-100 max-w-xs truncate" title={q.topic_name}>
                            {q.topic_name}
                          </span>
                        )}
                        <span className="text-slate-400 text-[11px] truncate max-w-[200px]" title={q.source_pdf}>
                          {q.source_pdf} (p.{q.page_number})
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {/* Review Status Badge */}
                        <span className={`text-[11px] px-2.5 py-0.5 font-bold uppercase rounded-full ${
                          isApproved ? 'bg-emerald-100 text-emerald-800 border border-emerald-300' :
                          isRejected ? 'bg-red-100 text-red-800 border border-red-300' :
                          isPromoted ? 'bg-indigo-100 text-indigo-800 border border-indigo-300' :
                          'bg-amber-100 text-amber-800 border border-amber-300'
                        }`}>
                          {q.review_status === 'PENDING_REVIEW' ? 'Needs Review' : q.review_status}
                        </span>
                        {q.staged_by && (
                          <span className="text-[11px] px-2 py-0.5 font-semibold rounded-full bg-slate-100 text-slate-700 border border-slate-200">
                            Staged by: {q.staged_by}
                          </span>
                        )}

                        <button
                          onClick={() => isEditingThis ? setEditingStagedId(null) : handleStartStagedEdit(q)}
                          className={`flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-lg cursor-pointer transition-colors shadow-2xs ${
                            isEditingThis
                              ? 'bg-indigo-600 text-white'
                              : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border border-slate-200'
                          }`}
                        >
                          <Edit3 className="h-3 w-3" /> {isEditingThis ? 'Close Edit' : 'Edit'}
                        </button>
                      </div>
                    </div>

                    {/* EDITING FORM */}
                    {isEditingThis ? (
                      <div className="mt-3 p-4 bg-slate-50 border border-indigo-200 rounded-xl space-y-4">
                        <div className="flex items-center justify-between pb-2 border-b border-slate-200">
                          <div className="flex items-center gap-2">
                            <Edit3 className="h-4 w-4 text-indigo-600" />
                            <span className="font-bold text-xs uppercase text-indigo-900 tracking-wide">
                              Correct Taxonomy & Content for Question #{q.id}
                            </span>
                          </div>
                          <span className="text-[11px] text-slate-500 font-medium">
                            Official JEE Main Canonical 3-Tier Hierarchy
                          </span>
                        </div>

                        {/* TAXONOMY DROPDOWNS */}
                        <div className="grid grid-cols-1 md:grid-cols-4 gap-3 bg-white p-3 rounded-lg border border-slate-200">
                          <div>
                            <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                              Subject
                            </label>
                            <select
                              value={editStagedSubject}
                              onChange={(e) => {
                                const s = e.target.value;
                                setEditStagedSubject(s);
                                const chs = (canonicalTaxonomy as any)[s] || [];
                                const firstUnit = chs[0]?.unit_code || '';
                                setEditStagedUnit(firstUnit);
                                const firstTopic = chs[0]?.topics?.[0]?.topic_code || '';
                                setEditStagedTopic(firstTopic);
                              }}
                              className="w-full text-xs p-2 rounded-lg border border-slate-300 font-semibold bg-white focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 cursor-pointer"
                            >
                              <option value="Physics">Physics</option>
                              <option value="Chemistry">Chemistry</option>
                              <option value="Mathematics">Mathematics</option>
                            </select>
                          </div>

                          <div>
                            <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                              Unit / Chapter ({((canonicalTaxonomy as any)[editStagedSubject] || []).length} Units)
                            </label>
                            <select
                              value={editStagedUnit}
                              onChange={(e) => {
                                const u = e.target.value;
                                setEditStagedUnit(u);
                                const chs = (canonicalTaxonomy as any)[editStagedSubject] || [];
                                const ch = chs.find((c: any) => c.unit_code === u);
                                const firstTopic = ch?.topics?.[0]?.topic_code || '';
                                setEditStagedTopic(firstTopic);
                              }}
                              className="w-full text-xs p-2 rounded-lg border border-slate-300 font-medium bg-white focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 cursor-pointer"
                            >
                              {((canonicalTaxonomy as any)[editStagedSubject] || []).map((ch: any) => (
                                <option key={ch.unit_code} value={ch.unit_code}>
                                  {ch.chapter_name} ({ch.unit_code})
                                </option>
                              ))}
                            </select>
                          </div>

                          <div>
                            <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                              Subunit / Topic
                            </label>
                            <select
                              value={editStagedTopic}
                              onChange={(e) => setEditStagedTopic(e.target.value)}
                              className="w-full text-xs p-2 rounded-lg border border-slate-300 font-medium bg-white focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 cursor-pointer"
                            >
                              {(((canonicalTaxonomy as any)[editStagedSubject] || [])
                                .find((c: any) => c.unit_code === editStagedUnit)?.topics || []).map((top: any) => (
                                <option key={top.topic_code} value={top.topic_code}>
                                  {top.topic_code}: {top.topic_name}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div>
                            <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                              Question Type
                            </label>
                            <select
                              value={editStagedType}
                              onChange={(e) => setEditStagedType(e.target.value)}
                              className="w-full text-xs p-2 rounded-lg border border-slate-300 font-semibold bg-white focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 cursor-pointer"
                            >
                              <option value="SINGLE_CHOICE">Single Choice MCQ</option>
                              <option value="NUMERICAL">Numerical / Integer</option>
                            </select>
                          </div>
                        </div>

                        {/* STEM EDIT */}
                        {q.diagram_s3_key && (
                          <ReviewImage
                            src={`${API_BASE}/api/v1/images/${encodeURIComponent(q.diagram_s3_key)}/raw`}
                            alt="Question diagram preview"
                            className="max-h-60 max-w-full rounded border border-slate-200 bg-white object-contain p-2"
                          />
                        )}
                        <div className="space-y-1">
                          <div className="flex items-center justify-between">
                            <label className="text-[11px] font-bold text-slate-600 uppercase">
                              Question Stem (LaTeX):
                            </label>
                            <span className="text-[11px] text-slate-400">Wrap math expressions in $...$</span>
                          </div>
                          <textarea
                            rows={4}
                            value={editStagedStem}
                            onChange={(e) => setEditStagedStem(e.target.value)}
                            className="w-full font-mono text-xs p-3 rounded-lg border border-slate-300 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 bg-white"
                          />
                          {editStagedStem && (
                            <div className="p-3 bg-white rounded-lg border border-slate-200 text-sm font-serif leading-relaxed text-slate-900 mt-1 whitespace-pre-wrap">
                              <div className="text-[10px] font-bold uppercase text-slate-400 mb-1">Live STEM Preview:</div>
                              <MathSpan text={editStagedStem} />
                            </div>
                          )}
                        </div>

                        {/* OPTIONS / NUMERICAL VALUE EDIT */}
                        {editStagedType !== 'NUMERICAL' && editStagedType !== 'NUMERICAL_VALUE' ? (
                          <div className="space-y-2">
                            <label className="text-[11px] font-bold text-slate-600 uppercase block">
                              Options (Click letter to designate Correct Answer):
                            </label>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                              {editStagedOptions.map((optText, optIdx) => {
                                const optLetter = String.fromCharCode(65 + optIdx);
                                const isCorrectKey = editStagedCorrectOption === optLetter;
                                return (
                                  <div key={optIdx} className={`p-2.5 rounded-lg border flex items-start gap-2 bg-white ${
                                    isCorrectKey ? 'border-emerald-500 ring-2 ring-emerald-500/20' : 'border-slate-200'
                                  }`}>
                                    <button
                                      type="button"
                                      onClick={() => setEditStagedCorrectOption(optLetter)}
                                      className={`w-7 h-7 rounded font-bold text-xs shrink-0 cursor-pointer transition-colors ${
                                        isCorrectKey ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                                      }`}
                                      title={`Mark Option ${optLetter} as correct`}
                                    >
                                      {optLetter}
                                    </button>
                                    <div className="grow space-y-1">
                                      <input
                                        type="text"
                                        value={optText}
                                        onChange={(e) => {
                                          const next = [...editStagedOptions];
                                          next[optIdx] = e.target.value;
                                          setEditStagedOptions(next);
                                        }}
                                        placeholder={`Option ${optLetter} text / LaTeX`}
                                        className="w-full text-xs p-1.5 rounded border border-slate-200 focus:outline-hidden focus:border-indigo-500"
                                      />
                                      {optText && (
                                        <div className="text-xs text-slate-700 pt-0.5">
                                          <MathSpan text={optText} />
                                        </div>
                                      )}
                                      {opts[optIdx]?.image_s3_key && (
                                        <ReviewImage
                                          src={`${API_BASE}/api/v1/images/${encodeURIComponent(opts[optIdx].image_s3_key)}/raw`}
                                          alt={`Option ${optLetter} image preview`}
                                          className="max-h-48 max-w-full rounded border border-slate-200 bg-white object-contain p-1"
                                        />
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        ) : (
                          <div>
                            <label className="text-[11px] font-bold text-slate-600 uppercase block mb-1">
                              Numerical Target / Correct Value:
                            </label>
                            <input
                              type="text"
                              value={editStagedCorrectOption}
                              onChange={(e) => setEditStagedCorrectOption(e.target.value)}
                              placeholder="e.g. 4, 3.14, 25"
                              className="w-48 text-xs p-2 rounded-lg border border-slate-300 font-mono font-bold text-emerald-700 bg-white"
                            />
                          </div>
                        )}

                        {/* SOLUTION EDIT */}
                        <div className="space-y-1">
                          <div className="flex items-center justify-between">
                            <label className="text-[11px] font-bold text-slate-600 uppercase">
                              Step-by-Step Solution & Proof (LaTeX):
                            </label>
                            <span className="text-[11px] text-slate-400">Pedagogical derivation</span>
                          </div>
                          <textarea
                            rows={4}
                            value={editStagedSolution}
                            onChange={(e) => setEditStagedSolution(e.target.value)}
                            className="w-full font-mono text-xs p-3 rounded-lg border border-slate-300 focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 bg-white"
                          />
                          {editStagedSolution && (
                            <div className="p-3 bg-indigo-50/40 border border-indigo-100 rounded-lg text-xs leading-relaxed text-slate-800 mt-1 whitespace-pre-wrap">
                              <div className="text-[10px] font-bold uppercase text-indigo-500 mb-1">Solution LaTeX Preview:</div>
                              <MathSpan text={editStagedSolution} />
                            </div>
                          )}
                        </div>

                        {/* FORM ACTIONS */}
                        <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200">
                          <button
                            type="button"
                            onClick={() => setEditingStagedId(null)}
                            className="px-3 py-1.5 text-xs font-semibold text-slate-600 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={savingStagedEdit}
                            onClick={() => handleSaveStagedEdit(q.id, false)}
                            className="flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-2xs cursor-pointer disabled:opacity-50"
                          >
                            <Save className="h-3.5 w-3.5" />
                            {savingStagedEdit ? 'Saving...' : 'Save Taxonomy & Edits'}
                          </button>
                          <button
                            type="button"
                            disabled={savingStagedEdit}
                            onClick={() => handleSaveStagedEdit(q.id, true)}
                            className="flex items-center gap-1.5 px-4 py-1.5 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg shadow-2xs cursor-pointer disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Save & Approve for Live Database
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        {/* STEM */}
                        <div className="text-base text-slate-900 leading-relaxed font-serif my-3 whitespace-pre-wrap">
                          <MathSpan text={q.question_text_latex} />
                        </div>

                        {/* DIAGRAM */}
                        {q.diagram_s3_key && (
                          <div className="p-2 border border-slate-200 rounded-lg max-w-md bg-white my-2">
                            <ReviewImage
                              src={`${API_BASE}/api/v1/images/${encodeURIComponent(q.diagram_s3_key)}/raw`}
                              alt="Question Diagram"
                              className="max-h-60 mx-auto rounded object-contain"
                            />
                          </div>
                        )}

                        {/* DISCREPANCY QUICK-RESOLVER BANNER */}
                        {hasDiscrepancy && (
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3 bg-amber-50/90 border border-amber-200 rounded-lg text-xs my-3 text-amber-900 shadow-2xs">
                            <div className="flex items-center gap-2">
                              <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
                              <span>
                                Qwen extracted <b>Option {q.correct_option}</b>, but AIR-1 Blind Solver derived <b>Option {q.solver_option}</b>.
                              </span>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                onClick={() => handleSelectAnswer(q.id, q.solver_option)}
                                className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white font-semibold rounded cursor-pointer transition-colors shadow-2xs"
                              >
                                Set to Solver ({q.solver_option}) & Approve
                              </button>
                              <button
                                onClick={() => handleSelectAnswer(q.id, q.correct_option)}
                                className="px-2.5 py-1 bg-white hover:bg-amber-100 text-amber-800 border border-amber-300 font-semibold rounded cursor-pointer transition-colors"
                              >
                                Keep Extracted ({q.correct_option})
                              </button>
                            </div>
                          </div>
                        )}

                        {/* OPTIONS DISPLAY (WITH INTERACTIVE TEST MODE & REVEAL BUTTON) OR NUMERICAL DISPLAY */}
                        {(() => {
                          const isNumerical = q.question_type === 'NUMERICAL' || q.question_type === 'NUMERICAL_VALUE' || q.question_type === 'INTEGER' || q.question_type === 'INTEGER_ANSWER' || q.question_type === 'FILL_IN_THE_BLANK';
                          const validOptions = opts.filter((opt: any) => {
                            const t = typeof opt === 'string' ? opt : (opt?.text || '');
                            return t.trim().length > 0 || Boolean(typeof opt === 'object' && opt?.image_s3_key);
                          });
                          const hasValidOptions = validOptions.length > 0;

                          if (isNumerical) {
                            const hasNumericTarget = q.numerical_target !== null && q.numerical_target !== undefined;
                            const hasValidOptionTarget = Boolean(q.correct_option && !['A', 'B', 'C', 'D', 'E', 'F'].includes(q.correct_option.trim().toUpperCase()));
                            const hasTarget = hasNumericTarget || hasValidOptionTarget;
                            const targetVal = hasNumericTarget 
                              ? String(q.numerical_target) 
                              : (hasValidOptionTarget ? q.correct_option : null);
                            const isRevealed = showAllStagedAnswers || Boolean(stagedRevealedAnswers[q.id]);
                            return (
                              <div className="p-4 bg-emerald-50/60 rounded-xl border border-emerald-200 my-3 space-y-2">
                                <div className="flex items-center justify-between">
                                  <span className="text-xs font-bold text-emerald-900 flex items-center gap-1.5 uppercase tracking-wide">
                                    <Sparkles className="h-4 w-4 text-emerald-600" />
                                    Section B: Numerical Value Question (No A/B/C/D Options in JEE)
                                  </span>
                                  {hasTarget && (
                                    <button
                                      onClick={() => setStagedRevealedAnswers(prev => ({ ...prev, [q.id]: !prev[q.id] }))}
                                      className="text-xs text-emerald-700 hover:text-emerald-900 font-semibold cursor-pointer underline"
                                    >
                                      {isRevealed ? 'Hide Target Value' : 'Reveal Target Value'}
                                    </button>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-3 pt-1">
                                  <span className="text-xs text-slate-700 font-semibold">Official Answer Key Target:</span>
                                  {hasTarget ? (
                                    <>
                                      <span className="font-mono font-extrabold text-emerald-800 bg-white px-3.5 py-1 rounded-lg border border-emerald-300 text-base shadow-2xs">
                                        {isRevealed ? targetVal : '••••'}
                                      </span>
                                      {isRevealed && (
                                        <span className="text-xs text-emerald-700 font-medium">
                                          (Candidate must type this numerical value in exam CBT)
                                        </span>
                                      )}
                                    </>
                                  ) : (
                                    <span className="text-xs text-amber-800 bg-amber-50 px-3 py-1 rounded-lg border border-amber-300 font-semibold flex items-center gap-1.5">
                                      <AlertTriangle className="h-3.5 w-3.5 text-amber-600 shrink-0" />
                                      Answer Key Pending Verification (Click [Edit & Correct] above to set target value)
                                    </span>
                                  )}
                                </div>
                              </div>
                            );
                          }

                          if (!hasValidOptions) {
                            return (
                              <div className="p-3 bg-amber-50 rounded-lg border border-amber-200 text-xs text-amber-900 my-3 flex items-center gap-2">
                                <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
                                <span>Options for this question contained visual chemical structures or diagrams not captured in text OCR (automatically held in Review/Issues).</span>
                              </div>
                            );
                          }

                          return (
                            <div className="space-y-1.5 my-3">
                              <div className="flex items-center justify-between mb-1">
                                <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                                  Options (Click to test your answer):
                                </span>
                                <div className="flex items-center gap-2">
                                  {Boolean(stagedRevealedAnswers[q.id]) && !q.correct_option && (
                                    <span className="text-[11px] text-amber-700 bg-amber-50 px-2 py-0.5 rounded border border-amber-200 font-semibold">
                                      Key Pending Review
                                    </span>
                                  )}
                                  <button
                                    onClick={() => setStagedRevealedAnswers(prev => ({ ...prev, [q.id]: !prev[q.id] }))}
                                    className="text-xs text-indigo-600 hover:text-indigo-800 font-semibold cursor-pointer"
                                  >
                                    {stagedRevealedAnswers[q.id] ? 'Hide Correct Answer' : 'Reveal Correct Answer'}
                                  </button>
                                </div>
                              </div>
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                {opts.map((opt: any, optIdx: number) => {
                                  const optLabel = String.fromCharCode(65 + optIdx);
                                  const hasKey = Boolean(q.correct_option && q.correct_option.trim());
                                  const isCorrect = hasKey && (q.correct_option || '').trim().toUpperCase() === optLabel;
                                  const isSelected = stagedUserAnswers[q.id] === optLabel;
                                  const isRevealed = showAllStagedAnswers || Boolean(stagedRevealedAnswers[q.id]);
                                  const hasAnswered = Boolean(stagedUserAnswers[q.id]);
                                  const showCorrectHighlight = isCorrect && (isRevealed || hasAnswered);

                                  let cardStyle = 'bg-slate-50/70 border-slate-200 text-slate-800 hover:bg-slate-100/70';
                                  if (isSelected) {
                                    cardStyle = isCorrect
                                      ? 'bg-emerald-50 border-emerald-400 ring-2 ring-emerald-500/20 text-emerald-950 font-bold'
                                      : 'bg-rose-50 border-rose-400 ring-2 ring-rose-500/20 text-rose-950 font-medium';
                                  } else if (showCorrectHighlight) {
                                    cardStyle = 'bg-emerald-50/60 border-emerald-300 text-emerald-900 font-semibold';
                                  }

                                  return (
                                    <div
                                      key={optIdx}
                                      onClick={() => setStagedUserAnswers(prev => ({ ...prev, [q.id]: optLabel }))}
                                      className={`p-3 rounded-lg border text-sm flex items-start gap-2.5 cursor-pointer transition-all ${cardStyle}`}
                                    >
                                      <span className={`font-semibold text-xs rounded px-2 py-0.5 border shrink-0 ${
                                        isSelected && isCorrect ? 'bg-emerald-600 text-white border-emerald-600' :
                                        isSelected && !isCorrect ? 'bg-rose-600 text-white border-rose-600' :
                                        showCorrectHighlight ? 'bg-emerald-600 text-white border-emerald-600' :
                                        'bg-white text-slate-700 border-slate-200'
                                      }`}>
                                        {optLabel}
                                      </span>
                                      <div className="grow">
                                        <MathSpan text={typeof opt === 'string' ? opt : (opt.text || '')} />
                                        {typeof opt === 'object' && opt?.image_s3_key && (
                                          <ReviewImage
                                            src={`${API_BASE}/api/v1/images/${encodeURIComponent(opt.image_s3_key)}/raw`}
                                            alt={`Option ${optLabel}`}
                                            className="max-h-24 w-auto rounded border border-slate-200 bg-white p-1 mt-1"
                                          />
                                        )}
                                      </div>
                                      {showCorrectHighlight && (
                                        <span className="text-[10px] font-bold uppercase bg-emerald-100 text-emerald-800 border border-emerald-200 px-1.5 py-0.5 rounded shrink-0 flex items-center gap-0.5">
                                          <Check className="h-3 w-3" /> Correct Key
                                        </span>
                                      )}
                                      {q.solver_option === optLabel && !isCorrect && (
                                        <span className="text-[10px] font-bold uppercase bg-amber-100 text-amber-800 border border-amber-200 px-1.5 py-0.5 rounded shrink-0">
                                          Solver: {optLabel}
                                        </span>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })()}

                        {/* GUARDRAIL FLAW WARNINGS */}
                        {notes.length > 0 && (
                          <div className="p-3 bg-red-50/80 border border-red-200 rounded-lg text-xs text-red-800 my-2">
                            <div className="font-semibold flex items-center gap-1.5 mb-1">
                              <XCircle className="h-3.5 w-3.5" /> Guardrail Issues Detected:
                            </div>
                            <ul className="list-disc list-inside space-y-0.5">
                              {notes.map((n: string, i: number) => (
                                <li key={i}>{n}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {/* SOLUTION & REVIEW DECISION FOOTER */}
                        <div className="pt-3 mt-3 border-t border-slate-100 space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div>
                              {q.solution_text_latex ? (
                                <span className="text-[11px] font-bold uppercase tracking-wider text-indigo-600">
                                  Solution
                                </span>
                              ) : (
                                <span className="text-[11px] text-slate-400">No solution text</span>
                              )}
                            </div>

                            <div className="flex items-center gap-2">
                              <button
                                onClick={() => handleReject(q.id)}
                                disabled={isRejected || isPromoted || !!pendingReviewIds[q.id]}
                                className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg hover:bg-rose-100 disabled:opacity-40 transition-colors cursor-pointer"
                              >
                                <X className="h-3.5 w-3.5" />
                                {isRejected ? 'Rejected' : 'Reject / Skip'}
                              </button>
                              <button
                                onClick={() => handleApprove(q.id)}
                                disabled={isApproved || isPromoted || !!pendingReviewIds[q.id]}
                                className="flex items-center gap-1.5 px-4 py-1.5 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg disabled:opacity-40 transition-colors cursor-pointer shadow-xs"
                              >
                                <Check className="h-3.5 w-3.5" />
                                {isApproved ? 'Approved ✓' : isPromoted ? 'Promoted Live' : 'Approve to Add'}
                              </button>
                            </div>
                          </div>

                          {q.solution_text_latex && (
                            <div className="p-4 bg-indigo-50/40 border border-indigo-100 rounded-lg text-xs leading-relaxed text-slate-800 whitespace-pre-wrap">
                              <MathSpan text={q.solution_text_latex} />
                            </div>
                          )}
                        </div>

                        {/* SOLVER REASONING TOGGLE */}
                        {q.solver_reasoning && (
                          <div className="my-2 border-t border-slate-100 pt-2">
                            <button
                              onClick={() => toggleReasoning(q.id)}
                              className="flex items-center gap-1 text-xs font-semibold text-slate-600 hover:text-slate-800 cursor-pointer"
                            >
                              {expandedReasoning[q.id] ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                              {expandedReasoning[q.id] ? 'Hide Blind Solver Derivation' : 'View AIR-1 Blind Solver Derivation'}
                            </button>
                            {expandedReasoning[q.id] && (
                              <div className="mt-2 p-3 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-800 font-mono leading-relaxed">
                                <MathSpan text={q.solver_reasoning} />
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : activeTab === 'manifest' ? (
        /* MANIFEST TABLE */
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden shadow-2xs">
          <div className="p-4 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
            <div className="text-xs font-bold text-slate-700 uppercase tracking-wider">
              Discovered PDF Ingestion Queue
            </div>
            <div className="text-xs text-slate-500">
              Total 801 Chapter & Test PDFs
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-100/70 text-slate-600 uppercase border-b border-slate-200 font-semibold">
                <tr>
                  <th className="px-4 py-3">#</th>
                  <th className="px-4 py-3">Subject</th>
                  <th className="px-4 py-3">PDF Filename</th>
                  <th className="px-4 py-3">Chapter</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Extracted</th>
                  <th className="px-4 py-3 text-right">Passed</th>
                  <th className="px-4 py-3 text-right">Tokens</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {manifest.map(m => (
                  <tr key={m.id} className="hover:bg-slate-50/50">
                    <td className="px-4 py-2.5 font-mono text-slate-400">{m.id}</td>
                    <td className="px-4 py-2.5 font-semibold text-indigo-700">{m.subject}</td>
                    <td className="px-4 py-2.5 font-medium max-w-xs truncate" title={m.pdf_filename}>{m.pdf_filename}</td>
                    <td className="px-4 py-2.5 text-slate-500">{m.chapter_guess || '—'}</td>
                    <td className="px-4 py-2.5">
                      <span className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                        m.status === 'COMPLETED' ? 'bg-emerald-100 text-emerald-800' :
                        m.status === 'IN_PROGRESS' ? 'bg-indigo-100 text-indigo-800 animate-pulse' :
                        m.status === 'FAILED' ? 'bg-red-100 text-red-800' :
                        'bg-slate-100 text-slate-600'
                      }`}>
                        {m.status}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono">{m.extracted_questions}</td>
                    <td className="px-4 py-2.5 text-right font-mono text-emerald-600 font-semibold">{m.passed_guardrails}</td>
                    <td className="px-4 py-2.5 text-right font-mono text-purple-600">{Number(m.total_tokens_used || 0).toLocaleString()}</td>
                    <td className="px-4 py-2.5 text-right">
                      {m.status === 'PENDING' ? (
                        <button
                          onClick={() => handleExtractNext(m.pdf_path)}
                          disabled={extracting}
                          className="px-2.5 py-1 bg-violet-50 hover:bg-violet-100 text-violet-700 border border-violet-200 rounded font-semibold text-[11px] cursor-pointer transition-colors shadow-2xs"
                        >
                          Extract Now
                        </button>
                      ) : (
                        <span className="text-slate-400 text-[11px] font-mono">Done</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* VAULT BANNER */}
          <div className="bg-gradient-to-r from-emerald-900 via-teal-900 to-slate-900 text-white rounded-xl p-5 shadow-sm border border-emerald-700/40">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 mb-1">
                  <span className="px-2.5 py-0.5 text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 rounded-full flex items-center gap-1.5">
                    <Sparkles className="h-3 w-3" /> Gold Standard Vault
                  </span>
                  <span className="text-xs text-emerald-200/70 font-mono">public.verified_questions</span>
                </div>
                <h3 className="text-lg font-bold tracking-tight text-white flex items-center gap-2">
                  <Award className="h-5 w-5 text-emerald-400" /> 100% Verified Questions Vault
                </h3>
                <p className="text-xs text-emerald-100/80 max-w-2xl mt-1 leading-relaxed">
                  Only 100% flawless questions confirmed by <strong>AIR-1 Blind Solver parity</strong> (Answer Key == Solver Proof) or <strong>manual expert review</strong>. Fully air-gapped from unverified staging questions.
                </p>
              </div>

              {/* KPI STATS */}
              <div className="flex flex-wrap items-center gap-2 bg-white/10 p-2.5 rounded-lg border border-white/10 backdrop-blur-xs shrink-0">
                <div className="text-center px-3 py-1 border-r border-white/10">
                  <div className="text-lg font-black text-emerald-300 font-mono">{vvSummary?.total_verified || vvTotal}</div>
                  <div className="text-[10px] uppercase font-bold text-emerald-100/70 tracking-wider">Total Vault</div>
                </div>
                <div className="text-center px-3 py-1 border-r border-white/10">
                  <div className="text-lg font-black text-amber-300 font-mono">{vvSummary?.by_method?.DUAL_VERIFIED || 0}</div>
                  <div className="text-[10px] uppercase font-bold text-amber-100/70 tracking-wider">Dual Verified</div>
                </div>
                <div className="text-center px-3 py-1 border-r border-white/10">
                  <div className="text-lg font-black text-cyan-300 font-mono">{vvSummary?.by_method?.BLIND_SOLVER_PARITY || 0}</div>
                  <div className="text-[10px] uppercase font-bold text-cyan-100/70 tracking-wider">Blind Parity</div>
                </div>
                <div className="text-center px-3 py-1">
                  <div className="text-lg font-black text-emerald-200 font-mono">{vvSummary?.by_method?.HUMAN_CHECK || 0}</div>
                  <div className="text-[10px] uppercase font-bold text-emerald-100/70 tracking-wider">Human Checked</div>
                </div>
              </div>
            </div>
          </div>

          {/* FILTER TOOLBAR */}
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              {/* SUBJECT FILTER */}
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-slate-400 font-bold mr-1 uppercase tracking-wider text-[11px]">Subject:</span>
                {['ALL', 'PHYSICS', 'CHEMISTRY', 'MATHEMATICS'].map((subj) => {
                  const count = subj === 'ALL' 
                    ? vvSummary?.total_verified || vvTotal
                    : vvSummary?.by_subject?.[subj] || 0;
                  return (
                    <button
                      key={subj}
                      onClick={() => { setVvSubject(subj); setVvUnit('ALL'); setVvPage(0); }}
                      className={`px-3 py-1.5 rounded-full font-bold transition-all cursor-pointer ${
                        vvSubject === subj
                          ? 'bg-slate-900 text-white shadow-2xs'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      {subj} <span className="opacity-70 font-mono font-normal">({count})</span>
                    </button>
                  );
                })}
              </div>

              {/* SEARCH */}
              <div className="flex items-center gap-2">
                <div className="relative">
                  <input
                    type="text"
                    value={vvSearch}
                    onChange={(e) => setVvSearch(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { setVvPage(0); fetchVerifiedQuestions(0, vvSubject, vvUnit, vvMethod, vvSearch); }}}
                    placeholder="Search verified vault..."
                    className="w-56 text-xs pl-8 pr-3 py-1.5 rounded-lg border border-slate-300 focus:outline-hidden focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500"
                  />
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                </div>
                <button
                  onClick={() => { setVvPage(0); fetchVerifiedQuestions(0, vvSubject, vvUnit, vvMethod, vvSearch); }}
                  className="px-3 py-1.5 text-xs font-bold bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 cursor-pointer shadow-2xs"
                >
                  Search
                </button>
              </div>
            </div>

            {/* METHOD FILTER */}
            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 text-xs">
              <span className="text-slate-400 font-bold mr-1 uppercase tracking-wider text-[11px]">Verification Source:</span>
              {[
                { id: 'ALL', label: 'All Verified', count: vvSummary?.total_verified || vvTotal },
                { id: 'DUAL_VERIFIED', label: '🏆 Dual Verified (Solver + Human)', count: vvSummary?.by_method?.DUAL_VERIFIED || 0 },
                { id: 'BLIND_SOLVER_PARITY', label: '🤖 Blind Solver Parity', count: vvSummary?.by_method?.BLIND_SOLVER_PARITY || 0 },
                { id: 'HUMAN_CHECK', label: '👁️ Human Expert Checked', count: vvSummary?.by_method?.HUMAN_CHECK || 0 },
              ].map((m) => (
                <button
                  key={m.id}
                  onClick={() => { setVvMethod(m.id); setVvPage(0); }}
                  className={`px-3 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    vvMethod === m.id
                      ? 'bg-emerald-100 text-emerald-900 border border-emerald-300 shadow-2xs'
                      : 'bg-slate-50 text-slate-600 border border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {m.label} <span className="font-mono font-normal opacity-70">({m.count})</span>
                </button>
              ))}
            </div>

            {/* CHAPTER / UNIT SELECTOR ROW IN VERIFIED VAULT */}
            <div className="pt-2.5 border-t border-slate-100 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[280px]">
                  <span className="text-slate-500 font-bold uppercase tracking-wider flex items-center gap-1.5 shrink-0">
                    <BookOpen className="h-3.5 w-3.5 text-emerald-600" />
                    Chapter / Unit:
                  </span>

                  <div className="relative flex-1 max-w-xl">
                    <select
                      value={vvUnit}
                      onChange={(e) => { setVvUnit(e.target.value); setVvPage(0); }}
                      className="w-full bg-white border border-slate-300 hover:border-emerald-400 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100 rounded-lg px-3 py-1.5 text-xs text-slate-800 font-medium transition-all cursor-pointer shadow-2xs appearance-none pr-8"
                    >
                      <option value="ALL">
                        🛡️ ALL CHAPTERS ({vvChapters.reduce((acc, c) => acc + (Number(c.verified_count) || 0), 0)} Verified · {vvChapters.reduce((acc, c) => acc + (Number(c.live_count) || 0), 0)} Live in DB)
                      </option>
                      {vvChapters.map((ch) => (
                        <option key={ch.unit_code} value={ch.unit_code}>
                          {ch.chapter_name} ({ch.unit_code}) — {ch.verified_count} verified • {ch.live_count} live in DB
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="h-3.5 w-3.5 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>

                  {vvUnit !== 'ALL' && (
                    <button
                      onClick={() => { setVvUnit('ALL'); setVvPage(0); }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition-colors cursor-pointer border border-slate-200"
                      title="Clear chapter filter"
                    >
                      <X className="h-3.5 w-3.5 text-slate-500" />
                      Clear Filter
                    </button>
                  )}
                </div>

                {/* Active Chapter Details Pill */}
                {vvUnit !== 'ALL' && (() => {
                  const activeCh = vvChapters.find(c => c.unit_code === vvUnit);
                  if (!activeCh) return null;
                  return (
                    <div className="flex items-center gap-2 bg-emerald-50/90 border border-emerald-200 text-emerald-900 px-3 py-1 rounded-lg text-xs shrink-0 shadow-2xs">
                      <span className="font-bold text-emerald-950 max-w-[220px] truncate" title={activeCh.chapter_name}>
                        {activeCh.chapter_name}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-emerald-200 text-emerald-800 text-[10px] font-mono font-bold">
                        {activeCh.unit_code}
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-white text-emerald-700 border border-emerald-200 text-[11px] font-semibold">
                        🛡️ {activeCh.verified_count} verified
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[11px] font-bold flex items-center gap-1 shadow-2xs">
                        <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse"></span>
                        {activeCh.live_count} live in DB
                      </span>
                    </div>
                  );
                })()}
              </div>

              {/* Quick Top Chapters Chips */}
              {vvChapters.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-slate-400 font-semibold text-[10px] uppercase tracking-wider mr-0.5">Top Units:</span>
                  {vvChapters.slice(0, 5).map(ch => (
                    <button
                      key={ch.unit_code}
                      onClick={() => { setVvUnit(vvUnit === ch.unit_code ? 'ALL' : ch.unit_code); setVvPage(0); }}
                      className={`px-2 py-0.5 rounded-md font-medium transition-all cursor-pointer flex items-center gap-1.5 ${
                        vvUnit === ch.unit_code
                          ? 'bg-emerald-700 text-white shadow-2xs'
                          : 'bg-white border border-slate-200 text-slate-700 hover:border-emerald-300 hover:bg-emerald-50/50'
                      }`}
                    >
                      <span className="truncate max-w-[130px]">{ch.chapter_name}</span>
                      <span className={`px-1 py-0.2 rounded text-[9px] font-mono ${vvUnit === ch.unit_code ? 'bg-emerald-900 text-emerald-100' : 'bg-slate-100 text-slate-600'}`}>
                        {ch.verified_count} ver
                      </span>
                      <span className={`px-1 py-0.2 rounded text-[9px] font-mono font-bold ${vvUnit === ch.unit_code ? 'bg-emerald-800 text-emerald-100' : 'bg-emerald-50 text-emerald-700'}`}>
                        {ch.live_count} live
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* QUESTIONS LIST */}
          {vvLoading ? (
            <div className="p-12 text-center text-slate-500 bg-white rounded-xl border border-slate-200">
              <RefreshCw className="h-6 w-6 animate-spin mx-auto text-emerald-600 mb-2" />
              <p className="text-xs font-medium">Loading verified questions vault...</p>
            </div>
          ) : vvQuestions.length === 0 ? (
            <div className="p-12 text-center text-slate-500 bg-white rounded-xl border border-slate-200 space-y-2">
              <ShieldCheck className="h-8 w-8 mx-auto text-emerald-600 opacity-60" />
              <p className="text-sm font-bold text-slate-700">No verified questions match current filter</p>
              <p className="text-xs text-slate-500">Try selecting "ALL" subjects or clearing your search filter.</p>
            </div>
          ) : (
            <div className="space-y-4">
              {vvDeleteMsg && (
                <div className="p-3 bg-rose-50 border border-rose-300 rounded-lg text-xs font-bold text-rose-800 flex items-center justify-between shadow-2xs">
                  <span className="flex items-center gap-1.5">
                    <Trash2 className="h-4 w-4 text-rose-600" /> {vvDeleteMsg}
                  </span>
                  <button onClick={() => setVvDeleteMsg(null)} className="text-rose-500 hover:text-rose-800 cursor-pointer">
                    <X className="h-4 w-4" />
                  </button>
                </div>
              )}

              {vvQuestions.map((q) => {
                const userAns = vvUserAnswers[q.question_uid];
                const isRevealed = vvRevealedAnswers[q.question_uid];
                const hasAnswered = !!userAns;
                const opts = Array.isArray(q.options) ? q.options : (typeof q.options === 'string' ? JSON.parse(q.options || '[]') : []);

                return (
                  <div key={q.question_uid} className="bg-white rounded-xl border border-emerald-200/80 p-5 shadow-2xs space-y-4 transition-all hover:border-emerald-300">
                    {/* CARD HEADER */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-bold text-slate-700 bg-slate-100 px-2.5 py-1 rounded">
                          #{q.id} ({q.question_uid.slice(0, 16)})
                        </span>
                        <span className={`text-[11px] font-bold px-2 py-0.5 rounded uppercase ${
                          q.subject === 'PHYSICS' ? 'bg-violet-100 text-violet-800' :
                          q.subject === 'CHEMISTRY' ? 'bg-cyan-100 text-cyan-800' :
                          'bg-amber-100 text-amber-800'
                        }`}>
                          {q.subject}
                        </span>
                        <span className="text-[11px] font-semibold text-slate-600 bg-slate-50 border border-slate-200 px-2 py-0.5 rounded">
                          {q.chapter_name || q.unit_code}
                        </span>
                        {q.primary_topic_code && (
                          <span className="text-[11px] font-mono text-indigo-700 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded">
                            {q.primary_topic_code}
                          </span>
                        )}

                        {/* VERIFICATION BADGE */}
                        {q.verification_method === 'DUAL_VERIFIED' ? (
                          <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-gradient-to-r from-amber-500 to-emerald-600 text-white flex items-center gap-1 shadow-2xs">
                            <Sparkles className="h-3 w-3" /> Dual Verified (AIR-1 Solver + Human)
                          </span>
                        ) : q.verification_method === 'HUMAN_CHECK' ? (
                          <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300 flex items-center gap-1">
                            <ShieldCheck className="h-3 w-3 text-emerald-600" /> Human Expert Verified
                          </span>
                        ) : (
                          <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-sky-100 text-sky-800 border border-sky-300 flex items-center gap-1">
                            <Cpu className="h-3 w-3 text-sky-600" /> Blind Solver 100% Parity
                          </span>
                        )}
                        {q.verified_by && (
                          <span className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-violet-100 text-violet-800 border border-violet-300">
                            Verified by: {q.verified_by}
                          </span>
                        )}
                      </div>

                      {/* CARD ACTIONS */}
                      <div className="flex items-center gap-2">
                        <div className="text-[11px] text-slate-400 font-mono hidden sm:block">
                          Verified: {q.verified_at ? new Date(q.verified_at).toLocaleDateString() : 'Active'}
                        </div>
                        <button
                          onClick={() => handleRemoveVerifiedQuestion(q.question_uid, q.id)}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-rose-700 bg-rose-50 hover:bg-rose-600 hover:text-white border border-rose-300 rounded-lg transition-all shadow-2xs cursor-pointer"
                          title="Remove question from 100% verified vault and quarantine from assessments"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Remove
                        </button>
                      </div>
                    </div>

                    {/* SOURCE PDF */}
                    {q.source_pdf && (
                      <div className="text-[11px] text-slate-400 truncate">
                        Source: {q.source_pdf}
                      </div>
                    )}

                    {/* STEM */}
                    <div className="text-sm font-medium leading-relaxed text-slate-900 bg-slate-50/60 p-4 rounded-lg border border-slate-100">
                      <MathSpan text={q.question_text_latex || ''} />
                    </div>

                    {/* DIAGRAM */}
                    {q.diagram_s3_key && (
                      <div className="p-2 border border-slate-200 rounded-lg max-w-md bg-white">
                        <ReviewImage
                          src={`${API_BASE}/api/v1/images/${encodeURIComponent(q.diagram_s3_key)}/raw`} 
                          alt="Question Diagram" 
                          className="max-h-60 mx-auto rounded object-contain"
                        />
                      </div>
                    )}

                    {/* OPTIONS (MCQ) OR NUMERICAL TARGET */}
                    {(() => {
                      const isNumerical = q.question_type === 'NUMERICAL' || (q.numerical_target !== null && q.numerical_target !== undefined);
                      const validOpts = (opts || []).filter((o: any) => {
                        const t = typeof o === 'string' ? o : (o?.text || '');
                        const img = typeof o === 'object' ? o?.image_s3_key : null;
                        return t.trim().length > 0 || Boolean(img);
                      });
                      const hasValidOpts = validOpts.length > 0;

                      if (isNumerical) {
                        const targetVal = q.numerical_target !== null && q.numerical_target !== undefined ? q.numerical_target : (q.correct_option || 'N/A');
                        return (
                          <div className="p-4 bg-emerald-50/60 rounded-xl border border-emerald-200 space-y-2">
                            <div className="flex items-center justify-between">
                              <span className="text-xs font-bold text-emerald-900 flex items-center gap-1.5 uppercase tracking-wide">
                                <Sparkles className="h-4 w-4 text-emerald-600" />
                                Section B: Numerical Value Question (No A/B/C/D Options in JEE)
                              </span>
                              <button
                                onClick={() => setVvRevealedAnswers(prev => ({ ...prev, [q.question_uid]: !prev[q.question_uid] }))}
                                className="text-xs text-emerald-700 hover:text-emerald-900 font-semibold cursor-pointer underline lowercase"
                              >
                                {isRevealed ? 'Hide Target Value' : 'Reveal Target Value'}
                              </button>
                            </div>
                            <div className="flex flex-wrap items-center gap-3 pt-1">
                              <span className="text-xs text-slate-700 font-semibold">Official Numerical Target:</span>
                              <span className="font-mono font-extrabold text-emerald-800 bg-white px-3.5 py-1 rounded-lg border border-emerald-300 text-base shadow-2xs">
                                {isRevealed ? `${targetVal} ${q.numerical_tolerance ? `(±${q.numerical_tolerance})` : ''}` : '••••'}
                              </span>
                              {isRevealed && (
                                <span className="text-xs text-emerald-700 font-medium">
                                  (Candidate types this integer answer in CBT exam)
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      }

                      if (!hasValidOpts) {
                        return null;
                      }

                      return (
                        <div className="space-y-2">
                          <div className="flex items-center justify-between text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                            <span>Options (Click to test your answer):</span>
                            <button
                              onClick={() => setVvRevealedAnswers(prev => ({ ...prev, [q.question_uid]: !prev[q.question_uid] }))}
                              className="text-emerald-700 hover:text-emerald-900 cursor-pointer font-bold lowercase tracking-normal"
                            >
                              {isRevealed ? 'Hide Correct Answer' : 'Reveal Correct Answer'}
                            </button>
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                            {opts.map((opt: any, oIdx: number) => {
                              const optText = typeof opt === 'string' ? opt : (opt?.text || '');
                              const optLabel = typeof opt === 'object' && opt?.key ? opt.key : String.fromCharCode(65 + oIdx);
                              const isCorrect = String(q.correct_option).trim().toUpperCase() === optLabel;
                              const isSelected = userAns === optLabel;

                              let optStyle = 'border-slate-200 bg-white hover:border-slate-300 text-slate-700';
                              if (isSelected) {
                                optStyle = isCorrect
                                  ? 'border-emerald-500 bg-emerald-50 text-emerald-900 ring-2 ring-emerald-500/30'
                                  : 'border-rose-500 bg-rose-50 text-rose-900 ring-2 ring-rose-500/30';
                              } else if (isRevealed && isCorrect) {
                                optStyle = 'border-emerald-500 bg-emerald-50/70 text-emerald-900 font-semibold';
                              }

                              return (
                                <button
                                  key={oIdx}
                                  onClick={() => setVvUserAnswers(prev => ({ ...prev, [q.question_uid]: optLabel }))}
                                  className={`text-left p-3 rounded-lg border text-xs font-medium flex items-start gap-2.5 transition-all cursor-pointer ${optStyle}`}
                                >
                                  <span className={`font-mono text-xs font-bold px-2 py-0.5 rounded shrink-0 ${
                                    isSelected && isCorrect ? 'bg-emerald-600 text-white' :
                                    isSelected && !isCorrect ? 'bg-rose-600 text-white' :
                                    isRevealed && isCorrect ? 'bg-emerald-600 text-white' :
                                    'bg-slate-100 text-slate-600'
                                  }`}>
                                    {optLabel}
                                  </span>
                                  <div className="flex-1 break-words">
                                    {optText && <MathSpan text={optText} />}
                                    {typeof opt === 'object' && opt?.image_s3_key && (
                                      <ReviewImage
                                        src={`${API_BASE}/api/v1/images/${encodeURIComponent(opt.image_s3_key)}/raw`}
                                        alt={`Option ${optLabel}`}
                                        className="max-h-24 w-auto rounded border border-slate-200 bg-white p-1 mt-1"
                                      />
                                    )}
                                  </div>
                                  {isSelected && (
                                    isCorrect ? (
                                      <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0 ml-1" />
                                    ) : (
                                      <XCircle className="h-4 w-4 text-rose-600 shrink-0 ml-1" />
                                    )
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}

                    {/* AIR-1 SOLVER PROOF ACCORDION */}
                    {q.solver_reasoning && (
                      <div className="pt-2 border-t border-slate-100">
                        <button
                          onClick={() => setVvExpandedSolution(prev => ({ ...prev, [`solver_${q.question_uid}`]: !prev[`solver_${q.question_uid}`] }))}
                          className="flex items-center gap-1.5 text-xs font-semibold text-sky-700 hover:text-sky-900 cursor-pointer"
                        >
                          {vvExpandedSolution[`solver_${q.question_uid}`] ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                          <Cpu className="h-3.5 w-3.5 text-sky-600" />
                          {vvExpandedSolution[`solver_${q.question_uid}`] ? 'Hide AIR-1 Solver Proof & Parity' : 'View AIR-1 Blind Solver Proof & Parity'}
                        </button>
                        {vvExpandedSolution[`solver_${q.question_uid}`] && (
                          <div className="mt-2.5 p-4 bg-sky-50/50 border border-sky-100 rounded-lg text-xs leading-relaxed text-slate-800 whitespace-pre-wrap font-mono">
                            <MathSpan text={q.solver_reasoning} />
                          </div>
                        )}
                      </div>
                    )}

                    {/* FULL SOLUTION ACCORDION */}
                    {q.solution_text_latex && (
                      <div className="pt-2 border-t border-slate-100">
                        <button
                          onClick={() => setVvExpandedSolution(prev => ({ ...prev, [q.question_uid]: !prev[q.question_uid] }))}
                          className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700 hover:text-emerald-900 cursor-pointer"
                        >
                          {vvExpandedSolution[q.question_uid] ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                          {vvExpandedSolution[q.question_uid] ? 'Hide Official Solution' : 'View Official Solution'}
                        </button>
                        {vvExpandedSolution[q.question_uid] && (
                          <div className="mt-2.5 p-4 bg-emerald-50/40 border border-emerald-100 rounded-lg text-xs leading-relaxed text-slate-800 whitespace-pre-wrap">
                            <MathSpan text={q.solution_text_latex} />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {/* PAGINATION CONTROLS */}
              <div className="bg-white p-4 rounded-xl border border-slate-200 flex items-center justify-between text-xs">
                <div className="text-slate-500 font-medium">
                  Showing {vvPage * vvLimit + 1}–{Math.min(vvTotal, (vvPage + 1) * vvLimit)} of <strong className="text-slate-800">{vvTotal}</strong> verified questions
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => { const p = Math.max(0, vvPage - 1); setVvPage(p); fetchVerifiedQuestions(p, vvSubject, vvMethod, vvSearch); }}
                    disabled={vvPage === 0 || vvLoading}
                    className="flex items-center gap-1 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg disabled:opacity-40 cursor-pointer"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" /> Previous
                  </button>
                  <span className="font-mono font-semibold px-2 text-slate-600">
                    Page {vvPage + 1} of {Math.max(1, Math.ceil(vvTotal / vvLimit))}
                  </span>
                  <button
                    onClick={() => { const p = vvPage + 1; setVvPage(p); fetchVerifiedQuestions(p, vvSubject, vvMethod, vvSearch); }}
                    disabled={(vvPage + 1) * vvLimit >= vvTotal || vvLoading}
                    className="flex items-center gap-1 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg disabled:opacity-40 cursor-pointer"
                  >
                    Next <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

