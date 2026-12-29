import defaultMdxComponents from 'fumadocs-ui/mdx';
import type { MDXComponents } from 'mdx/types';
import { ApiField, ApiParameters, ApiTypeBlock } from '@/components/api-reference';
import { BoundaryCallout } from '@/components/boundary-callout';
import { Accordion, Accordions } from 'fumadocs-ui/components/accordion';
import { Mermaid } from '@/components/mermaid';
import { TemplateGallery } from '@/components/template-gallery';

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    Accordion,
    Accordions,
    ApiField,
    ApiParameters,
    ApiTypeBlock,
    BoundaryCallout,
    Mermaid,
    TemplateGallery,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
