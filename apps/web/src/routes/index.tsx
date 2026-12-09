import { createFileRoute, redirect } from "@tanstack/react-router";
import { Button, Caption, CenteredLayout, Stack, Text, TextLink } from "@slashsuite/ui-react";
import { Page } from "#/components/ui";
import { getViewer } from "#/server/fns";
import { getSignInOptions } from "#/server/sign-in";
import { titled } from "#/lib/page-title";
import { HELP_URL, PRIVACY_URL, SUPPORT_MAILTO, TERMS_URL } from "#/lib/support";

export const Route = createFileRoute("/")({
  beforeLoad: async () => {
    if (await getViewer()) throw redirect({ to: "/orgs" });
  },
  loader: () => getSignInOptions(),
  head: () => titled(),
  component: SignIn,
});

function SignIn() {
  const { google } = Route.useLoaderData();
  return (
    <Page>
      <CenteredLayout title="PixelSlash" description="Visual review for every build.">
        <Stack gap="sm">
          <Button href="/auth/github">Sign in with GitHub</Button>
          {google && (
            <Button href="/auth/google" variant="outline">
              Sign in with Google
            </Button>
          )}
          <Caption>
            By signing in, you accept the{" "}
            <TextLink href={TERMS_URL} underline>
              Terms of Service
            </TextLink>{" "}
            for your business and our{" "}
            <TextLink href={PRIVACY_URL} underline>
              Privacy Policy
            </TextLink>
            .
          </Caption>
          <Text>
            Need help?{" "}
            <TextLink href={HELP_URL} underline>
              Read the docs
            </TextLink>{" "}
            or{" "}
            <TextLink href={SUPPORT_MAILTO} underline>
              contact support
            </TextLink>
            .
          </Text>
        </Stack>
      </CenteredLayout>
    </Page>
  );
}
