// Schema tab (prototype agents-pages §5, FR-30, FR-22 #2, D-20, D-221): the live version's input
// fields, nested fields listed under their object as `guest.name` or `rooms[].beds`, and the JSON
// Schema (draft 2020-12) the gateway validates calls against.

import {
  CONTRACT_FIELD_FORMAT_LABELS,
  type ContractDetail,
  type ContractField,
} from '@weir/schemas';
import {
  Badge,
  Button,
  Card,
  CardContent,
  JsonView,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@weir/ui';
import { Check, Copy } from 'lucide-react';
import { CardHead } from '../_components/card-head';
import { readableSchema } from './schema-order';

/** A field with its dotted path, nested fields after the object or list that holds them. */
interface FieldLine {
  path: string;
  depth: number;
  field: ContractField;
}

function fieldLines(fields: readonly ContractField[], prefix = '', depth = 0): FieldLine[] {
  return fields.flatMap((field) => {
    const path = `${prefix}${field.name}`;
    const nested = field.fields
      ? fieldLines(field.fields, `${path}.`, depth + 1)
      : field.items?.fields
        ? fieldLines(field.items.fields, `${path}[].`, depth + 1)
        : [];
    return [{ path, depth, field }, ...nested];
  });
}

function typeLabel(field: ContractField): string {
  return field.type === 'list' && field.items ? `list of ${field.items.type}` : field.type;
}

function FieldNotes({ field }: { field: ContractField }) {
  const item = field.items;
  const notes = [
    field.options ? `One of: ${field.options.join(', ')}` : null,
    field.format ? `Format: ${CONTRACT_FIELD_FORMAT_LABELS[field.format]}` : null,
    item?.options ? `Each one of: ${item.options.join(', ')}` : null,
    item?.format ? `Each in format: ${CONTRACT_FIELD_FORMAT_LABELS[item.format]}` : null,
    field.type === 'list' && !item ? 'Any values' : null,
    (field.type === 'object' && !field.fields) || (item?.type === 'object' && !item.fields)
      ? 'Any keys'
      : null,
  ].filter((note): note is string => note !== null);
  if (!field.description && notes.length === 0) return <span aria-hidden="true">–</span>;
  return (
    <>
      {field.description ? <span className="block">{field.description}</span> : null}
      {notes.map((note) => (
        <span key={note} className="block text-xs">
          {note}
        </span>
      ))}
    </>
  );
}

export function SchemaTab({ contract, onCopy }: { contract: ContractDetail; onCopy: () => void }) {
  const { fields, jsonSchema } = contract.current;
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2">
      <Card className="min-w-0">
        <CardHead
          title="Input fields"
          description="Validated by the gateway before anything runs"
        />
        <CardContent>
          <Table aria-label="Input fields">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Field</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Required</TableHead>
                <TableHead>Description</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {fieldLines(fields).map(({ path, depth, field }) => (
                <TableRow key={path}>
                  <TableCell
                    className="font-mono text-[13px]"
                    style={depth > 0 ? { paddingLeft: `${0.5 + depth}rem` } : undefined}
                  >
                    {path}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">{typeLabel(field)}</Badge>
                  </TableCell>
                  <TableCell>
                    {field.required ? (
                      <>
                        <Check aria-hidden="true" className="size-4 text-success" />
                        <span className="sr-only">Required</span>
                      </>
                    ) : (
                      <>
                        <span aria-hidden="true" className="text-muted-foreground">
                          –
                        </span>
                        <span className="sr-only">Optional</span>
                      </>
                    )}
                  </TableCell>
                  <TableCell className="whitespace-normal text-[13px] text-muted-foreground">
                    <FieldNotes field={field} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      <Card className="min-w-0">
        <CardHead
          title="JSON Schema"
          action={
            <Button variant="ghost" size="xs" onClick={onCopy}>
              <Copy aria-hidden="true" />
              Copy
            </Button>
          }
        />
        <CardContent>
          <JsonView value={readableSchema(jsonSchema)} label="JSON Schema" />
        </CardContent>
      </Card>
    </div>
  );
}
