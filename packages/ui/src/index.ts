// shadcn primitives and Weir components. Styles: `@weir/ui/globals.css` (shadcn variables with
// the Weir light and Weir dark sets, D-206, motion utilities) and `@weir/ui/tokens.css` (Weir tokens,
// CONVENTIONS §10.1). Primitives live in ./components (kebab-case, shadcn layout); Weir
// components in ./weir (PascalCase files, CONVENTIONS §4).
export const packageName = '@weir/ui';

export * from './components/alert';
export * from './components/badge';
export * from './components/button';
export * from './components/card';
export * from './components/chart';
export * from './components/checkbox';
export * from './components/command';
export * from './components/dialog';
export * from './components/dropdown-menu';
export * from './components/input';
export * from './components/label';
export * from './components/popover';
export * from './components/progress';
export * from './components/radio-group';
export * from './components/select';
export * from './components/sheet';
export * from './components/skeleton';
export * from './components/sonner';
export * from './components/switch';
export * from './components/table';
export * from './components/tabs';
export * from './components/textarea';
export * from './components/tooltip';
export { cn } from './lib/utils';
export * from './weir/CausationTree';
export * from './weir/CodeView';
export * from './weir/code-tokens';
export * from './weir/EmptyState';
export * from './weir/HashText';
export * from './weir/JsonView';
export * from './weir/json-tokens';
export * from './weir/KpiCard';
export * from './weir/LiveDot';
export * from './weir/PageHeader';
export * from './weir/RiskBadge';
export * from './weir/SourceLabel';
export * from './weir/StatusBadge';
export * from './weir/status-map';
export * from './weir/WeirLogo';
