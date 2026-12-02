'use client';

import { useState } from 'react';

export function Form({ children, onSubmit, disabled = false, resetOnSuccess = false, className = '' }) {
  const [submitting, setSubmitting] = useState(false);

  async function submit(event) {
    event.preventDefault();
    if (submitting) return;
    const form = event.currentTarget;
    const mode = event.nativeEvent.submitter?.value;
    const values = Object.fromEntries(new FormData(form));
    setSubmitting(true);
    try {
      const success = await onSubmit(values, mode);
      if (success && resetOnSuccess) form.reset();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={submit} className={className} aria-busy={submitting}>
      <fieldset disabled={disabled || submitting}>{children}</fieldset>
      {submitting && <p className="muted" role="status">Saving...</p>}
    </form>
  );
}

export function Field({ label, ...props }) {
  return <label>{label}<input {...props} /></label>;
}

export function TextArea({ label, ...props }) {
  return <label>{label}<textarea {...props} /></label>;
}

export function Select({ label, records, placeholder = 'Choose...', ...props }) {
  return (
    <label>{label}
      <select required {...props}>
        <option value="">{placeholder}</option>
        {records.map((record) => <option key={record.id} value={record.id}>{record.name}</option>)}
      </select>
    </label>
  );
}

export function Severity({ ...props }) {
  return <label>Severity<select name="severity" defaultValue="SEV-1" {...props}>
    {['SEV-1', 'SEV-2', 'SEV-3', 'SEV-4'].map((severity) => <option key={severity}>{severity}</option>)}
  </select></label>;
}

export function Panel({ title, subtitle, children, className = '' }) {
  return <section className={`panel ${className}`}>
    {title && <div className="panel-heading"><h2>{title}</h2>{subtitle && <p className="muted">{subtitle}</p>}</div>}
    {children}
  </section>;
}
