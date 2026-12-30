import { useRouter } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import {
  Button,
  Callout,
  Caption,
  Card,
  Cluster,
  Code,
  CopyLine,
  Input,
  Pill,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
  Text,
} from "@slashsuite/ui-react";
import { formatDateTime } from "#/lib/format";
import { issueOrgTokenFn, revokeOrgTokenFn } from "#/server/org-token-fns";

export type OrgToken = {
  id: string;
  name: string;
  prefix: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
};

/**
 * The org's CI tokens (ob 1787): one `psorg_` token reaches every project of the org, so a
 * monorepo's CI holds one secret, not one per package. Only an owner mints and revokes.
 */
export function OrgTokensPanel({
  orgId,
  orgName,
  tokens,
  hydrated,
  isOwner,
}: {
  orgId: string;
  orgName: string;
  tokens: OrgToken[];
  hydrated: boolean;
  /** The viewer owns the org: only then are Issue and Revoke shown. */
  isOwner: boolean;
}) {
  const [issued, setIssued] = useState<string | null>(null);
  return (
    <Card>
      <Stack gap="md">
        <Text>
          An org token lets CI reach every project in {orgName}: it creates a project by name with{" "}
          <Code>pixelslash project create</Code> and uploads to one with <Code>--project NAME</Code>
          . It is shown once, when issued. A project's own CI token, in its settings, still reaches
          only that project.
        </Text>
        {issued && (
          <Callout tone="warn" title="Copy this token now. It will not be shown again.">
            <CopyLine label="token" text={issued} data-testid="issued-org-token" />
          </Callout>
        )}
        {isOwner ? (
          <IssueForm orgId={orgId} onIssued={setIssued} />
        ) : (
          <Caption>Only an owner issues and revokes org tokens.</Caption>
        )}
        <TokenTable tokens={tokens} hydrated={hydrated} canRevoke={isOwner} />
      </Stack>
    </Card>
  );
}

function IssueForm({ orgId, onIssued }: { orgId: string; onIssued: (token: string) => void }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const empty = name.trim().length === 0;
  const emptyReason = "Name the token first: where it will be used.";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (empty) return;
    setError(null);
    setBusy(true);
    issueOrgTokenFn({ data: { orgId, name: name.trim() } })
      .then(async ({ token }) => {
        onIssued(token);
        setName("");
        await router.invalidate();
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <Stack as="form" gap="xs" onSubmit={submit}>
      <Cluster gap="sm">
        <Input
          aria-label="Org token name, e.g. monorepo CI"
          placeholder="e.g. monorepo CI"
          value={name}
          onChange={(e) => setName(e.target.value)}
          width="lg"
        />
        <Button
          type="submit"
          disabledReason={empty ? emptyReason : undefined}
          busy={busy && "Issuing…"}
        >
          Issue org token
        </Button>
      </Cluster>
      {error ? (
        <div role="alert">
          <Text tone="danger">{error}</Text>
        </div>
      ) : (
        empty && <Caption>{emptyReason}</Caption>
      )}
    </Stack>
  );
}

/** Every token of the org: a revoked one stays listed, greyed. */
function TokenTable({
  tokens,
  hydrated,
  canRevoke,
}: {
  tokens: OrgToken[];
  hydrated: boolean;
  canRevoke: boolean;
}) {
  const router = useRouter();
  const [revoking, setRevoking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revoke = async (tokenId: string) => {
    setError(null);
    setRevoking(tokenId);
    try {
      await revokeOrgTokenFn({ data: { tokenId } });
      await router.invalidate();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRevoking(null);
    }
  };
  if (tokens.length === 0) {
    return (
      <Text tone="muted" data-testid="no-org-tokens">
        No org tokens yet.
        {canRevoke && " Issue one above to use a single secret across a monorepo's CI."}
      </Text>
    );
  }
  return (
    <Stack gap="xs">
      {error && (
        <div role="alert">
          <Text tone="danger">{error}</Text>
        </div>
      )}
      <Table label="Org tokens">
        <TableHead>
          <TableRow>
            <TableHeaderCell>Name</TableHeaderCell>
            <TableHeaderCell>Token</TableHeaderCell>
            <TableHeaderCell>Created</TableHeaderCell>
            <TableHeaderCell>Last used</TableHeaderCell>
            <TableHeaderCell>Status</TableHeaderCell>
            <TableHeaderCell align="end" label="Actions" />
          </TableRow>
        </TableHead>
        <TableBody>
          {tokens.map((t) => (
            <TokenRow
              key={t.id}
              token={t}
              revoke={canRevoke && hydrated ? () => void revoke(t.id) : undefined}
              canRevoke={canRevoke}
              busy={revoking === t.id}
            />
          ))}
        </TableBody>
      </Table>
    </Stack>
  );
}

/** One token; an owner gets its Revoke button while it is active. */
function TokenRow({
  token: t,
  canRevoke,
  revoke,
  busy,
}: {
  token: OrgToken;
  canRevoke: boolean;
  revoke: (() => void) | undefined;
  busy: boolean;
}) {
  const active = !t.revokedAt;
  const tone = active ? undefined : "muted";
  return (
    <TableRow data-testid="org-token-row">
      <TableCell tone={active ? "strong" : "muted"}>{t.name}</TableCell>
      <TableCell mono tone={tone}>
        {t.prefix}…
      </TableCell>
      <TableCell tone={tone}>{formatDateTime(t.createdAt)}</TableCell>
      <TableCell tone={tone}>{t.lastUsedAt ? formatDateTime(t.lastUsedAt) : "never"}</TableCell>
      <TableCell>
        <Pill dot tone={active ? "positive" : "neutral"}>
          {active ? "active" : "revoked"}
        </Pill>
      </TableCell>
      <TableCell align="end">
        {active && canRevoke && (
          <Button
            variant="outline"
            disabled={!revoke}
            busy={busy && "Revoking…"}
            onClick={revoke}
            tone="danger"
            aria-label={`Revoke ${t.name}`}
          >
            Revoke
          </Button>
        )}
      </TableCell>
    </TableRow>
  );
}
