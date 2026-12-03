import { Button, Card, FieldDialog, Stack, Text } from "@slashsuite/ui-react";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { deleteOrgFn } from "#/server/fns";

/**
 * An owner's way to delete the org. The dialog asks for the org's name: the server checks it again,
 * then the org is gone from PixelSlash at once, for every member, and its stored builds and images are
 * erased within a day (the hourly purge, `src/db/org-delete.ts`, whose sweep-count test holds it to that).
 */
export function DeleteOrg({
  orgId,
  orgName,
  hydrated,
}: {
  orgId: string;
  orgName: string;
  hydrated: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const confirm = async (typed: string) => {
    if (typed !== orgName) throw new Error(`Type ${orgName} exactly to delete it.`);
    await deleteOrgFn({ data: { orgId, name: typed } });
    // Out of the org, the page falls back to the first one the viewer still belongs to.
    await router.navigate({ to: "/orgs", search: {} });
    await router.invalidate();
  };
  return (
    <Card tone="danger" title="Delete organization">
      <Stack gap="sm">
        <Text>
          Deleting {orgName} removes it from PixelSlash for every member straight away, with its
          projects, tokens and invites. Its stored builds and images are then erased for good within
          a day. This cannot be undone.
        </Text>
        <div>
          <Button
            variant="outline"
            tone="danger"
            disabled={!hydrated}
            onClick={() => setOpen(true)}
          >
            Delete organization
          </Button>
        </div>
      </Stack>
      {open && (
        <FieldDialog
          title={`Delete ${orgName}?`}
          description="It is gone for every member at once, and its stored builds and images are erased within a day. This cannot be undone."
          label={`Type ${orgName} to confirm`}
          placeholder={orgName}
          hint="The organization's name, exactly as shown."
          emptyReason="Type the organization's name to delete it."
          submit="Delete organization"
          busyLabel="Deleting…"
          onSubmit={confirm}
          onClose={() => setOpen(false)}
        />
      )}
    </Card>
  );
}
