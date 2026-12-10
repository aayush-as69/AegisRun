import ExecutionView from "@/components/ExecutionView";

export const metadata = { title: "Live execution · AegisRun" };

export default async function ExecutionPage({ params }) {
  const { id } = await params;
  return <ExecutionView id={id} />;
}
