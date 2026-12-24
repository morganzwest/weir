'use client';

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  EmptyState,
  HashText,
  Input,
  JsonView,
  KpiCard,
  Label,
  LiveDot,
  PageHeader,
  Progress,
  RISK_LEVELS,
  RiskBadge,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  Skeleton,
  SOURCE_KINDS,
  SourceLabel,
  STATUSES,
  StatusBadge,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsCount,
  TabsList,
  TabsTrigger,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  toast,
} from '@weir/ui';
import {
  Activity,
  CircleAlert,
  CircleCheck,
  Clock,
  Copy,
  Ellipsis,
  FileText,
  Inbox,
  Info,
  LayoutDashboard,
  Moon,
  Play,
  Plus,
  Send,
  Sun,
  Trash2,
  TriangleAlert,
  Zap,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';

const SAMPLE_PAYLOAD = {
  reservationId: 'RES-48213',
  guestName: '[redacted]',
  apartment: 'Arvel Shoreditch 4B',
  requestedTime: '11:00',
  nights: 3,
  vip: true,
  note: null,
  tags: ['early_checkin', 'whatsapp'],
};

const SAMPLE_HASH = '9f2c4be1a07d3e58c61b0f94d2a7e3c5b8f1046ad9e27c3b5f80a1d4c6e9b273';

type EventRow = {
  id: string;
  name: string;
  status: string;
  source: { kind: string; label?: string };
  time: string;
  fresh?: boolean;
};

const INITIAL_ROWS: EventRow[] = [
  {
    id: 'evt_01jf8c2k9q',
    name: 'guest.checkin.early_request',
    status: 'accepted',
    source: { kind: 'agent', label: 'Guest Experience' },
    time: '14:03:22',
  },
  {
    id: 'evt_01jf8c1x4m',
    name: 'maintenance.fault.reported',
    status: 'blocked',
    source: { kind: 'webhook' },
    time: '14:02:57',
  },
  {
    id: 'evt_01jf8c0r7t',
    name: 'housekeeping.schedule.tick',
    status: 'accepted',
    source: { kind: 'schedule' },
    time: '14:00:00',
  },
];

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-4 border-t pt-8">
      <h2 id={id} className="font-semibold text-lg tracking-[-0.02em]">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-3">{children}</div>;
}

/** Every packages/ui primitive and Weir component, for visual and accessibility checks. */
export function UiGallery({ initialTheme }: { initialTheme: Theme }) {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [rows, setRows] = useState<EventRow[]>(INITIAL_ROWS);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [live, setLive] = useState(true);
  const [showClosed, setShowClosed] = useState(true);
  // Set once React has hydrated, so e2e tests click only after handlers are attached.
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => setHydrated(true), []);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('dark', theme === 'dark');
    return () => root.classList.remove('dark');
  }, [theme]);

  const addRow = () => {
    setRows((current) => [
      {
        id: `evt_new_${current.length}`,
        name: 'guest.message.received',
        status: 'running',
        source: { kind: 'channel' },
        time: new Date().toISOString().slice(11, 19),
        fresh: true,
      },
      ...current,
    ]);
  };

  return (
    <div className="min-h-dvh bg-background text-foreground" data-hydrated={hydrated || undefined}>
      <main className="mx-auto max-w-[1400px] space-y-8 px-4 pt-6 pb-12 sm:px-6">
        <PageHeader
          title="UI kit"
          description="Every primitive and Weir component from packages/ui. Development only: this page is not found in production."
          actions={
            <fieldset className="flex items-center gap-1 rounded-lg border p-1">
              <legend className="sr-only">Theme</legend>
              <Button
                size="sm"
                variant={theme === 'light' ? 'secondary' : 'ghost'}
                aria-pressed={theme === 'light'}
                onClick={() => setTheme('light')}
                data-testid="theme-light"
              >
                <Sun aria-hidden="true" />
                Light
              </Button>
              <Button
                size="sm"
                variant={theme === 'dark' ? 'secondary' : 'ghost'}
                aria-pressed={theme === 'dark'}
                onClick={() => setTheme('dark')}
                data-testid="theme-dark"
              >
                <Moon aria-hidden="true" />
                Dark
              </Button>
            </fieldset>
          }
        />

        <Section id="buttons" title="Button">
          <Row>
            <Button>
              <Send aria-hidden="true" />
              Send event
            </Button>
            <Button variant="secondary">Secondary</Button>
            <Button variant="outline">Outline</Button>
            <Button variant="ghost">Ghost</Button>
            <Button variant="destructive">
              <Trash2 aria-hidden="true" />
              Delete flow
            </Button>
            <Button variant="link">Link</Button>
            <Button disabled>Disabled</Button>
          </Row>
          <Row>
            <Button size="lg">Large</Button>
            <Button size="sm">Small</Button>
            <Button size="xs">Extra small</Button>
            <Button size="icon" variant="outline" aria-label="Add">
              <Plus aria-hidden="true" />
            </Button>
            <Button size="icon-sm" variant="ghost" aria-label="More actions">
              <Ellipsis aria-hidden="true" />
            </Button>
            <Button size="icon-xs" variant="ghost" aria-label="Copy">
              <Copy aria-hidden="true" />
            </Button>
            <Button asChild variant="outline">
              <a href="#badges">Link styled as a button</a>
            </Button>
          </Row>
        </Section>

        <Section id="badges" title="Badge">
          <Row>
            <Badge>Default</Badge>
            <Badge variant="secondary">Secondary</Badge>
            <Badge variant="outline">Outline</Badge>
            <Badge variant="destructive">Destructive</Badge>
            <Badge variant="success">Success</Badge>
            <Badge variant="warning">Warning</Badge>
            <Badge variant="danger">Danger</Badge>
            <Badge variant="info">Info</Badge>
            <Badge variant="agent">Agent</Badge>
          </Row>
        </Section>

        <Section id="status" title="StatusBadge and RiskBadge">
          <ul className="flex flex-wrap gap-2" aria-label="Every status">
            {STATUSES.map((status) => (
              <li key={status}>
                <StatusBadge status={status} />
              </li>
            ))}
            <li>
              <StatusBadge status="on_hold" />
            </li>
          </ul>
          <Row>
            {RISK_LEVELS.map((risk) => (
              <RiskBadge key={risk} risk={risk} />
            ))}
          </Row>
        </Section>

        <Section id="forms" title="Input, Textarea, Select, Checkbox, Switch, Label">
          <div className="grid gap-6 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="ui-event-name">Event name</Label>
              <Input id="ui-event-name" placeholder="guest.checkin.early_request" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ui-invalid">Idempotency key</Label>
              <Input
                id="ui-invalid"
                defaultValue="has spaces"
                aria-invalid="true"
                aria-describedby="ui-invalid-error"
              />
              <p id="ui-invalid-error" className="text-[13px] text-danger">
                Use letters, numbers, dots, dashes and underscores only.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="ui-notes">Notes</Label>
              <Textarea id="ui-notes" placeholder="Why are you making this change?" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ui-payload">Payload</Label>
              <Textarea
                id="ui-payload"
                variant="code"
                defaultValue={JSON.stringify({ reservationId: 'RES-48213' }, null, 2)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ui-role">Role</Label>
              <Select defaultValue="builder">
                <SelectTrigger id="ui-role" className="w-56">
                  <SelectValue placeholder="Choose a role" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectLabel>Roles</SelectLabel>
                    <SelectItem value="owner">Owner</SelectItem>
                    <SelectItem value="admin">Admin</SelectItem>
                    <SelectItem value="builder">Builder</SelectItem>
                    <SelectItem value="approver">Approver</SelectItem>
                    <SelectItem value="viewer">Viewer</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <Checkbox id="ui-redact" defaultChecked />
                <Label htmlFor="ui-redact">Redact personal data in payloads</Label>
              </div>
              <div className="flex items-center gap-2">
                <Checkbox id="ui-disabled" disabled />
                <Label htmlFor="ui-disabled">Disabled option</Label>
              </div>
              <div className="flex items-center gap-2">
                <Switch id="ui-loop" defaultChecked />
                <Label htmlFor="ui-loop">Loop detection</Label>
              </div>
              <div className="flex items-center gap-2">
                <Switch id="ui-hold" />
                <Label htmlFor="ui-hold">Legal hold</Label>
              </div>
            </div>
          </div>
        </Section>

        <Section id="tabs" title="Tabs">
          <Tabs defaultValue="all">
            <TabsList aria-label="Event status">
              <TabsTrigger value="all">
                All<TabsCount>128</TabsCount>
              </TabsTrigger>
              <TabsTrigger value="accepted">
                Accepted<TabsCount>121</TabsCount>
              </TabsTrigger>
              <TabsTrigger value="blocked">
                Blocked<TabsCount>7</TabsCount>
              </TabsTrigger>
            </TabsList>
            <TabsContent value="all">All events in this workspace.</TabsContent>
            <TabsContent value="accepted">Events that passed every check.</TabsContent>
            <TabsContent value="blocked">Events a gateway check stopped.</TabsContent>
          </Tabs>
          <Tabs defaultValue="general">
            <TabsList variant="underline" aria-label="Settings">
              <TabsTrigger value="general">General</TabsTrigger>
              <TabsTrigger value="members">Members</TabsTrigger>
              <TabsTrigger value="providers">Model providers</TabsTrigger>
            </TabsList>
            <TabsContent value="general">Organisation name, time zone and security.</TabsContent>
            <TabsContent value="members">People with access to this organisation.</TabsContent>
            <TabsContent value="providers">Bring your own model provider keys.</TabsContent>
          </Tabs>
        </Section>

        <Section id="cards" title="Card and KpiCard">
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <KpiCard
              label="Events today"
              icon={Zap}
              value="1,204"
              description="7 blocked by guardrails"
              href="#cards"
            />
            <KpiCard label="Runs active" icon={Play} value="12" description="3 waiting" />
            <KpiCard
              label="Approvals"
              icon={Inbox}
              value="4"
              description="1 past SLA"
              href="#cards"
            />
            <KpiCard label="Agent cost" icon={Activity} value="£12.84" description="Today" />
          </div>
          <div className="grid gap-4 sm:grid-cols-4">
            <KpiCard size="compact" label="Duration" icon={Clock} value="4.2s" />
            <KpiCard size="compact" label="Steps" value="5 completed of 6" />
            <KpiCard size="compact" label="Agent tokens" value="3,412 in 2 calls" />
            <KpiCard size="compact" label="Agent cost" value="£0.0123" />
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <Card>
              <CardHeader>
                <div>
                  <CardTitle>Get started</CardTitle>
                  <CardDescription>2 of 6 complete</CardDescription>
                </div>
                <CardAction>
                  <Progress value={33} aria-label="Onboarding progress" className="w-[200px]" />
                </CardAction>
              </CardHeader>
              <CardContent>Connect a model provider, then create your first agent.</CardContent>
              <CardFooter>
                <Button variant="outline" size="sm">
                  Skip for now
                </Button>
                <Button size="sm">Continue</Button>
              </CardFooter>
            </Card>
            <Card variant="flat">
              <CardHeader>
                <CardTitle>Flat card</CardTitle>
              </CardHeader>
              <CardContent>No shadow, for nesting inside other surfaces.</CardContent>
            </Card>
          </div>
        </Section>

        <Section id="table" title="Table">
          <Row>
            <Button variant="outline" size="sm" onClick={addRow} data-testid="add-row">
              <Plus aria-hidden="true" />
              Add a live row
            </Button>
            <span className="text-[13px] text-muted-foreground">
              New rows flash once (animate-flash).
            </span>
          </Row>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Event</TableHead>
                <TableHead>Source</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>ID</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row, index) => (
                <TableRow
                  key={row.id}
                  data-state={index === rows.length - 1 ? 'selected' : undefined}
                  className={row.fresh ? 'animate-flash' : undefined}
                >
                  <TableCell className="font-mono text-xs tabular-nums">{row.time}</TableCell>
                  <TableCell className="font-mono text-xs">{row.name}</TableCell>
                  <TableCell>
                    <SourceLabel kind={row.source.kind} label={row.source.label} />
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={row.status} />
                  </TableCell>
                  <TableCell>
                    <HashText value={row.id} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>

        <Section id="alerts" title="Alert">
          <div className="grid gap-3 md:grid-cols-2">
            <Alert>
              <Info aria-hidden="true" />
              <AlertTitle>Default</AlertTitle>
              <AlertDescription>Neutral information about this page.</AlertDescription>
            </Alert>
            <Alert variant="info">
              <Info aria-hidden="true" />
              <AlertTitle>Replay in progress</AlertTitle>
              <AlertDescription>Runs resume from their last checkpoint.</AlertDescription>
            </Alert>
            <Alert variant="success">
              <CircleCheck aria-hidden="true" />
              <AlertTitle>Ledger verified</AlertTitle>
              <AlertDescription>All 9,412 entries match their hashes.</AlertDescription>
            </Alert>
            <Alert variant="warning">
              <TriangleAlert aria-hidden="true" />
              <AlertTitle>Budget nearly spent</AlertTitle>
              <AlertDescription>This run has used 92% of its token budget.</AlertDescription>
            </Alert>
            <Alert variant="danger">
              <CircleAlert aria-hidden="true" />
              <AlertTitle>Verification failed</AlertTitle>
              <AlertDescription>Entry 4,120 does not match the previous hash.</AlertDescription>
            </Alert>
            <Alert variant="agent">
              <Info aria-hidden="true" />
              <AlertTitle>Suggested by an agent</AlertTitle>
              <AlertDescription>
                Guest Experience recommends approving this request.
              </AlertDescription>
            </Alert>
          </div>
        </Section>

        <Section id="progress" title="Progress and Skeleton">
          <div className="grid max-w-md gap-3">
            <Progress value={40} aria-label="Default progress" />
            <Progress value={85} variant="warning" aria-label="Token budget used" />
            <Progress value={100} variant="danger" aria-label="Rate limit used" />
          </div>
          <div className="space-y-2" data-testid="skeleton">
            <Skeleton className="h-4 w-64" />
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-24 w-full max-w-md" />
          </div>
        </Section>

        <Section id="overlays" title="Dialog, Sheet, DropdownMenu, Tooltip, Command, Sonner">
          <Row>
            <Dialog>
              <DialogTrigger asChild>
                <Button variant="destructive" data-testid="open-dialog">
                  Revoke key
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Revoke this API key?</DialogTitle>
                  <DialogDescription>
                    Requests using it will fail straight away. Events already received are kept.
                    This cannot be undone.
                  </DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <DialogClose asChild>
                    <Button variant="outline">Cancel</Button>
                  </DialogClose>
                  <DialogClose asChild>
                    <Button variant="destructive">Revoke key</Button>
                  </DialogClose>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Sheet>
              <SheetTrigger asChild>
                <Button variant="outline" data-testid="open-sheet">
                  <FileText aria-hidden="true" />
                  Open event
                </Button>
              </SheetTrigger>
              <SheetContent>
                <SheetHeader>
                  <SheetTitle>guest.checkin.early_request</SheetTitle>
                  <SheetDescription>Received 14:03:22 from Guest Experience</SheetDescription>
                </SheetHeader>
                <SheetBody className="space-y-4">
                  <Row>
                    <StatusBadge status="accepted" />
                    <SourceLabel kind="agent" label="Guest Experience" />
                  </Row>
                  <JsonView value={SAMPLE_PAYLOAD} label="Event payload" />
                </SheetBody>
                <SheetFooter>
                  <Button variant="outline" size="sm">
                    Copy payload
                  </Button>
                </SheetFooter>
              </SheetContent>
            </Sheet>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" data-testid="open-menu">
                  Actions
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-56">
                <DropdownMenuLabel>Flow</DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem>
                  <Play aria-hidden="true" />
                  Run now
                  <DropdownMenuShortcut>⌘R</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem>
                  <Copy aria-hidden="true" />
                  Duplicate
                </DropdownMenuItem>
                <DropdownMenuCheckboxItem checked={showClosed} onCheckedChange={setShowClosed}>
                  Show closed runs
                </DropdownMenuCheckboxItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive">
                  <Trash2 aria-hidden="true" />
                  Delete flow
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" size="icon" aria-label="Keyboard shortcuts">
                  <Info aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Keyboard shortcuts</TooltipContent>
            </Tooltip>

            <Button
              variant="outline"
              onClick={() => setPaletteOpen(true)}
              data-testid="open-palette"
            >
              Open command palette
            </Button>
            <CommandDialog open={paletteOpen} onOpenChange={setPaletteOpen}>
              <CommandInput placeholder="Search pages and actions" aria-label="Search" />
              <CommandList>
                <CommandEmpty>No results.</CommandEmpty>
                <CommandGroup heading="Pages">
                  <CommandItem>
                    <LayoutDashboard aria-hidden="true" />
                    Overview
                  </CommandItem>
                  <CommandItem>
                    <Zap aria-hidden="true" />
                    Events
                  </CommandItem>
                </CommandGroup>
              </CommandList>
            </CommandDialog>

            <Button variant="outline" onClick={() => toast.success('Flow published')}>
              Success toast
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                toast.error('Run failed', {
                  description: 'Step 3 of 6 returned an error.',
                  action: { label: 'Retry', onClick: () => undefined },
                  duration: 7000,
                })
              }
            >
              Error toast
            </Button>
            <Button variant="outline" onClick={() => toast.info('Agent suggested a reply')}>
              Info toast
            </Button>
            <Button variant="outline" onClick={() => toast.warning('Approaching rate limit')}>
              Warning toast
            </Button>
          </Row>
          <Command className="max-w-md rounded-lg border">
            <CommandInput placeholder="Filter contracts" aria-label="Filter contracts" />
            <CommandList>
              <CommandEmpty>No contracts found.</CommandEmpty>
              <CommandGroup heading="Contracts">
                <CommandItem>
                  request_early_checkin
                  <CommandShortcut>v3</CommandShortcut>
                </CommandItem>
                <CommandItem>
                  report_fault
                  <CommandShortcut>v1</CommandShortcut>
                </CommandItem>
              </CommandGroup>
              <CommandSeparator />
              <CommandGroup heading="Actions">
                <CommandItem>New contract</CommandItem>
              </CommandGroup>
            </CommandList>
          </Command>
        </Section>

        <Section id="weir" title="EmptyState, JsonView, HashText, LiveDot, SourceLabel">
          <div className="grid gap-4 md:grid-cols-2">
            <EmptyState
              icon={Zap}
              title="No events yet"
              description="Events arrive from agents, webhooks, schedules and the API. Send one to see the gateway at work."
              action={
                <Button>
                  <Send aria-hidden="true" />
                  Send event
                </Button>
              }
            />
            <JsonView value={SAMPLE_PAYLOAD} label="Sample payload" />
          </div>
          <dl className="grid grid-cols-[minmax(110px,max-content)_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13.5px]">
            <dt className="text-muted-foreground">Entry hash</dt>
            <dd>
              <HashText value={SAMPLE_HASH} />
            </dd>
            <dt className="text-muted-foreground">Short hash</dt>
            <dd>
              <HashText value={SAMPLE_HASH} chars={12} copyable label="entry hash" />
            </dd>
            <dt className="text-muted-foreground">Stream</dt>
            <dd className="flex items-center gap-3">
              <LiveDot live={live} data-testid="live-dot" />
              <Button variant="outline" size="xs" onClick={() => setLive((value) => !value)}>
                {live ? 'Pause' : 'Resume'}
              </Button>
              <LiveDot live={false} showLabel={false} />
            </dd>
          </dl>
          <ul className="flex flex-wrap gap-4" aria-label="Event sources">
            {Object.keys(SOURCE_KINDS).map((kind) => (
              <li key={kind}>
                <SourceLabel kind={kind} label={kind === 'agent' ? 'Guest Experience' : null} />
              </li>
            ))}
            <li>
              <SourceLabel kind="flow" label="Deleted flow" />
            </li>
          </ul>
        </Section>
      </main>
      {/* Toasts render in the root layout's Toaster (T1.3). */}
    </div>
  );
}
