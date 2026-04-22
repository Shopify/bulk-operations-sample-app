/**
 * Return the currently-running nuke job (if any) plus the most recent history.
 * The UI polls this while a nuke is in progress.
 */
import type { LoaderFunctionArgs } from "react-router";
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import { getCurrentNukeRun, listNukeRuns } from "../lib/cleanup.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  const current = await getCurrentNukeRun();
  const recent = await listNukeRuns(5);
  return data({ current, recent });
};
