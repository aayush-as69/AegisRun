import { redirect } from "next/navigation";

// The standalone trace page was merged into the tabbed execution view (Timeline / Tool calls / Recovery / Audit).
export default async function TraceRedirect({ params }) {
  const { id } = await params;
  redirect(`/executions/${id}`);
}
