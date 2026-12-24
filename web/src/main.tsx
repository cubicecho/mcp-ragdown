import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TokenGate } from "@/components/token-gate";
import { useThemePreference } from "@/components/ui/theme-preference";
import { ToastProvider } from "@/components/ui/toast";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ApiError } from "@/lib/api";
import { GraphQLRequestError } from "@/lib/graphql";
import { router } from "@/router";
import "./index.css";

/** The lowest HTTP status that says the server failed, not the request. */
const FIRST_SERVER_FAULT = 500;

/**
 * Whether an error is the server's refusal, which a retry would only repeat.
 *
 * @param error - What a query failed with.
 * @returns false for a server fault or a request that got no answer.
 */
const isRefusal = (error: unknown) =>
  (error instanceof ApiError && error.status < FIRST_SERVER_FAULT) ||
  (error instanceof GraphQLRequestError && error.isRefusal);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: true,
      retry: (failures, error) => !isRefusal(error) && failures < 2,
    },
  },
});

/**
 * Applies the stored theme on every screen, the token gate included, and keeps "system" in step
 * with the OS while the app is open. `index.html` has already painted it before this mounts.
 */
function App() {
  useThemePreference();
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ToastProvider>
          <TokenGate>
            <RouterProvider router={router} />
          </TokenGate>
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

const root = document.getElementById("root");
if (!root) {
  throw new Error("#root is missing from index.html");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
