import type { ReactNode } from 'react';
import Image from 'next/image';
import { CopyCommand } from '@/components/copy-command';
import { getTemplates, type StarterTemplate } from '@/lib/templates';

/** One card for each template, then the children as the last card. */
export function TemplateGallery({ children }: { children?: ReactNode }) {
  return (
    <ul className="template-gallery not-prose">
      {getTemplates().map((template) => <TemplateCard key={template.name} template={template} />)}
      {children && <li className="template-card template-connect">{children}</li>}
    </ul>
  );
}

function TemplateCard({ template }: { template: StarterTemplate }) {
  const { name, title, job, runsAs, shows, command, firstRun, proof, preview, picture } = template;
  return (
    <li className="template-card">
      {picture ? (
        <div className="template-picture">
          <Image src={picture.light} alt={`The ${title} page`} width={1280} height={800} className="dark:hidden" />
          <Image src={picture.dark} alt={`The ${title} page`} width={1280} height={800} className="hidden dark:block" />
        </div>
      ) : (
        <pre className="template-picture template-terminal" aria-label={`First commands for ${title}`}>
          {firstRun.slice(0, 4).map((line) => <span key={line}>{line}</span>)}
        </pre>
      )}
      <div className="template-body">
        <div className="template-title">
          <h2 id={name}>{title}</h2>
          <span className="template-badge">{runsAs}</span>
          {preview && <span className="template-badge">Preview</span>}
        </div>
        <p className="template-job">{job}</p>
        <CopyCommand command={command} />
        <p className="template-shows">Shows {shows.join(', ')}.{proof && ` ${proof}`}</p>
      </div>
    </li>
  );
}
