import { createFileRoute } from "@tanstack/react-router";
import { loadYardPreview, YardPreviewPage } from "../yard-preview/page.tsx";

export const Route = createFileRoute("/yard-preview/$slug")({
  loader: ({ params }) => loadYardPreview(params.slug),
  head: ({ loaderData }) => {
    const title =
      loaderData && loaderData.kind === "ready"
        ? `${loaderData.yard.name} (${loaderData.yard.city}, ${loaderData.yard.state}) | Website Redesign Preview`
        : "Yard Website Preview | Junkyard Index";

    const description =
      loaderData && loaderData.kind === "ready"
        ? `Private interactive website preview for ${loaderData.yard.name} in ${loaderData.yard.city}, ${loaderData.yard.state} powered by ${loaderData.yard.activeCount.toLocaleString()} live vehicles.`
        : "Private salvage yard website concept preview.";

    return {
      meta: [
        { title },
        { name: "description", content: description },
        { name: "robots", content: "noindex, nofollow" },
        { name: "referrer", content: "no-referrer" },
      ],
    };
  },
  component: YardPreviewRoute,
});

function YardPreviewRoute() {
  const data = Route.useLoaderData();

  return <YardPreviewPage initialData={data} />;
}
