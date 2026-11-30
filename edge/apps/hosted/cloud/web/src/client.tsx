import { hydrateStart } from "@tanstack/react-start/client";
import { RouterProvider } from "@tanstack/react-router";
import { hydrateRoot } from "react-dom/client";

const router = await hydrateStart();

hydrateRoot(document, <RouterProvider router={router} />);
