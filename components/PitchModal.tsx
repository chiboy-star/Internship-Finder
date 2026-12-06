'use client';

import React, { useState, useEffect } from 'react';
import { X, Copy, Check, Eye, EyeOff, Sparkles, Printer, AlertCircle, ShieldAlert, ExternalLink } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '../lib/utils';

interface PitchModalProps {
  isOpen: boolean;
  onClose: () => void;
  companyName: string;
  companyContext?: string;
  hasVerifiedContactPage?: boolean;
  contactSourceUrl?: string;
}

export function PitchModal({
  isOpen,
  onClose,
  companyName,
  companyContext,
  hasVerifiedContactPage = true,
  contactSourceUrl,
}: PitchModalProps) {
  const [passphrase, setPassphrase] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [specificDetail, setSpecificDetail] = useState('');
  const [chosenProject, setChosenProject] = useState('Finance Manager PWA');
  const [pitchText, setPitchText] = useState('');
  const [wordCount, setWordCount] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [userContactName, setUserContactName] = useState('');
  const [userContactDetail, setUserContactDetail] = useState('');

  const hasUserSuppliedContact = Boolean(userContactName.trim() || userContactDetail.trim());
  const canGeneratePitch = hasVerifiedContactPage || hasUserSuppliedContact;

  const encodedComp = encodeURIComponent(companyName);
  const linkedInSearchUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodedComp}+recruiter`;

  useEffect(() => {
    const savedPass = localStorage.getItem('app-passphrase');
    if (savedPass) setPassphrase(savedPass);
  }, []);

  const handleGenerate = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!canGeneratePitch) {
      setErrorMessage('Enter a contact (name, email, or URL) you found to draft a pitch for this company.');
      toast.error('Please supply a contact you found first');
      return;
    }

    setIsLoading(true);
    setErrorMessage('');

    try {
      if (passphrase) {
        localStorage.setItem('app-passphrase', passphrase);
      }

      const res = await fetch('/api/pitch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-app-passphrase': passphrase,
        },
        body: JSON.stringify({
          companyName,
          companyContext,
          specificDetail,
          chosenProject,
          passphrase,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to generate pitch');
      }

      setPitchText(data.draft);
      setWordCount(data.wordCount);
      toast.success('Outreach pitch generated successfully');
    } catch (err: any) {
      setErrorMessage(err.message || 'Error creating pitch');
      toast.error(err.message || 'Error creating pitch');
    } finally {
      setIsLoading(false);
    }
  };

  const handleCopy = () => {
    if (!pitchText) return;
    navigator.clipboard.writeText(pitchText);
    setCopied(true);
    toast.success('Pitch copied to clipboard');
    setTimeout(() => setCopied(false), 2000);
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-background-light dark:bg-background-dark border border-hairline-light dark:border-hairline-dark rounded-[12px] p-6 sm:p-8 shadow-2xl relative my-8"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="pitch-modal-title"
      >
        {/* Header */}
        <div className="flex items-center justify-between pb-4 border-b border-hairline-light dark:border-hairline-dark">
          <div>
            <span className="editorial-label text-brass-light dark:text-brass-dark">Outreach Drafter</span>
            <h2 id="pitch-modal-title" className="text-2xl font-serif font-bold text-ink-light dark:text-ink-dark mt-1">
              Draft Pitch to {companyName}
            </h2>
          </div>
          <button
            onClick={onClose}
            aria-label="Close dialog"
            className="hit-slop p-2 text-muted-light dark:text-muted-dark hover:text-ink-light dark:hover:text-ink-dark rounded-[8px]"
          >
            <X className="w-5 h-5" strokeWidth={1.5} />
          </button>
        </div>

        {/* Safeguard: For 403/unreachable companies, allow user-supplied contact labelled "contact supplied by you" */}
        {!hasVerifiedContactPage && (
          <div className="mt-5 p-4 rounded-[12px] bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center space-x-2 text-amber-900 dark:text-amber-300 font-semibold text-xs">
                <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span>Careers page unreachable / 403 — supply a contact you found</span>
              </div>
              <a
                href={linkedInSearchUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] text-brass-light dark:text-brass-dark underline inline-flex items-center gap-1 shrink-0 font-medium"
              >
                <span>Search LinkedIn</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <input
                type="text"
                value={userContactName}
                onChange={(e) => setUserContactName(e.target.value)}
                placeholder="Contact name (e.g. Jane Doe, Eng Manager)"
                className="px-3 py-1.5 rounded-[8px] bg-background-light dark:bg-background-dark border border-hairline-light dark:border-hairline-dark text-xs text-ink-light dark:text-ink-dark focus:outline-none focus:ring-1 focus:ring-brass-light"
              />
              <input
                type="text"
                value={userContactDetail}
                onChange={(e) => setUserContactDetail(e.target.value)}
                placeholder="Email or LinkedIn / careers URL you found"
                className="px-3 py-1.5 rounded-[8px] bg-background-light dark:bg-background-dark border border-hairline-light dark:border-hairline-dark text-xs text-ink-light dark:text-ink-dark focus:outline-none focus:ring-1 focus:ring-brass-light"
              />
            </div>
            {hasUserSuppliedContact && (
              <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5" />
                <span>
                  Contact ready ({userContactName || userContactDetail}) — <em>contact supplied by you</em>
                </span>
              </div>
            )}
          </div>
        )}

        {canGeneratePitch && (
          /* Active Form for Reachable Companies OR Companies with User-Supplied Contact */
          <form onSubmit={handleGenerate} className="mt-5 space-y-4">
            {hasVerifiedContactPage && contactSourceUrl && (
              <div className="text-xs text-muted-light dark:text-muted-dark bg-hairline-light/30 dark:bg-hairline-dark/30 p-2.5 rounded-[8px] border border-hairline-light dark:border-hairline-dark flex items-center justify-between">
                <span>Careers page reachable:</span>
                <a
                  href={contactSourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-brass-light dark:text-brass-dark underline inline-flex items-center gap-1 font-medium"
                >
                  <span>View Source Page</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            )}
            {!hasVerifiedContactPage && hasUserSuppliedContact && (
              <div className="text-xs text-muted-light dark:text-muted-dark bg-hairline-light/30 dark:bg-hairline-dark/30 p-2.5 rounded-[8px] border border-hairline-light dark:border-hairline-dark flex items-center justify-between">
                <span>Contact route: <strong className="text-ink-light dark:text-ink-dark">{[userContactName, userContactDetail].filter(Boolean).join(' · ')}</strong></span>
                <span className="text-[10px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded bg-brass-light/15 text-brass-light dark:text-brass-dark">
                  contact supplied by you
                </span>
              </div>
            )}

            {/* Passphrase Gate with Password Visibility Toggle */}
            <div>
              <label className="block editorial-label mb-1.5" htmlFor="passphrase-input">
                Quota Passphrase Gate
              </label>
              <div className="relative">
                <input
                  id="passphrase-input"
                  type={showPassphrase ? 'text' : 'password'}
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder="Enter APP_PASSPHRASE if set..."
                  aria-describedby="passphrase-help"
                  className="w-full px-3 py-2 pr-10 rounded-[8px] bg-background-light dark:bg-background-dark border border-hairline-light dark:border-hairline-dark text-sm text-ink-light dark:text-ink-dark focus:outline-none focus:ring-1 focus:ring-brass-light"
                />
                <button
                  type="button"
                  onClick={() => setShowPassphrase((v) => !v)}
                  aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-muted-light dark:text-muted-dark hover:text-ink-light dark:hover:text-ink-dark"
                >
                  {showPassphrase ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <p id="passphrase-help" className="text-xs text-muted-light dark:text-muted-dark mt-1">
                Passphrase protects your free Gemini quota.
              </p>
            </div>

            {/* Project Choice */}
            <div>
              <label className="block editorial-label mb-1.5" htmlFor="project-select">
                Featured Project (Includes UTM tracking)
              </label>
              <select
                id="project-select"
                value={chosenProject}
                onChange={(e) => setChosenProject(e.target.value)}
                className="w-full px-3 py-2 rounded-[8px] bg-background-light dark:bg-background-dark border border-hairline-light dark:border-hairline-dark text-sm text-ink-light dark:text-ink-dark focus:outline-none focus:ring-1 focus:ring-brass-light"
              >
                <option value="Finance Manager PWA">Finance Manager PWA (Offline-capable, Next.js, Supabase)</option>
                <option value="Aurelia Grand Resort">Aurelia Grand Resort (Responsive hospitality luxury UI, Tailwind)</option>
                <option value="Developer Portfolio">Developer Portfolio (Minimalist editorial design)</option>
              </select>
            </div>

            {/* Specific Observation */}
            <div>
              <label className="block editorial-label mb-1.5" htmlFor="specific-detail">
                Specific Company Observation (Mandatory Rule)
              </label>
              <input
                id="specific-detail"
                type="text"
                value={specificDetail}
                onChange={(e) => setSpecificDetail(e.target.value)}
                placeholder="e.g. Loved your recent launch of the new developer payments SDK..."
                className="w-full px-3 py-2 rounded-[8px] bg-background-light dark:bg-background-dark border border-hairline-light dark:border-hairline-dark text-sm text-ink-light dark:text-ink-dark focus:outline-none focus:ring-1 focus:ring-brass-light"
              />
            </div>

            {errorMessage && (
              <div className="flex items-center text-xs text-red-600 dark:text-red-400 gap-1.5 py-1">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}

            <div className="pt-2">
              <button
                type="submit"
                disabled={isLoading}
                className="w-full py-2.5 px-4 rounded-[8px] bg-ink-light text-background-light dark:bg-ink-dark dark:text-background-dark font-medium text-sm hover:opacity-90 transition-opacity flex items-center justify-center space-x-2"
              >
                {isLoading ? (
                  <span>Generating Draft...</span>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4 text-brass-light dark:text-brass-dark" />
                    <span>Generate Outreach Pitch</span>
                  </>
                )}
              </button>
            </div>
          </form>
        )}

        {/* Pitch Draft Result */}
        {pitchText && (
          <div className="mt-6 pt-6 border-t border-hairline-light dark:border-hairline-dark space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-2">
                <span className="editorial-label">Generated Pitch</span>
                <span
                  className={cn(
                    'text-xs tabular-nums px-2 py-0.5 rounded-[4px] border font-medium',
                    wordCount <= 120
                      ? 'border-hairline-light dark:border-hairline-dark text-muted-light dark:text-muted-dark'
                      : 'border-red-400 text-red-600 dark:text-red-400'
                  )}
                >
                  {wordCount} / 120 words {wordCount <= 120 ? '✓' : '(Over limit)'}
                </span>
              </div>

              <div className="flex items-center space-x-2">
                <button
                  type="button"
                  onClick={() => window.print()}
                  aria-label="Print pitch"
                  className="p-1.5 rounded-[8px] hover:bg-hairline-light/50 dark:hover:bg-hairline-dark/50 text-muted-light dark:text-muted-dark hover:text-ink-light dark:hover:text-ink-dark transition-colors"
                >
                  <Printer className="w-4 h-4" strokeWidth={1.5} />
                </button>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="hit-slop flex items-center space-x-1.5 px-3 py-1 text-xs font-medium rounded-[8px] border border-hairline-light dark:border-hairline-dark bg-background-light dark:bg-background-dark text-ink-light dark:text-ink-dark hover:bg-hairline-light/40 dark:hover:bg-hairline-dark/40 transition-colors"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copied ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>

            <pre className="p-4 rounded-[8px] bg-hairline-light/30 dark:bg-hairline-dark/30 border border-hairline-light dark:border-hairline-dark text-xs sm:text-sm font-sans whitespace-pre-wrap text-ink-light dark:text-ink-dark leading-relaxed">
              {pitchText}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}

