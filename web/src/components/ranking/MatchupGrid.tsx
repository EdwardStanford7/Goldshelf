import type { ReactNode } from "react";

/** Keep both choices within the available height, with a real column for “vs”. */
export function MatchupGrid({ children, testId }: { children: ReactNode; testId: string }) {
    return (
        <div
            className="mx-auto grid w-full min-w-0 max-w-[min(58rem,calc((100dvh-17rem)*1.15+6rem))] grid-cols-[minmax(0,1fr)_clamp(2.25rem,5vw,5rem)_minmax(0,1fr)] items-center gap-[clamp(0.5rem,2vw,1.75rem)] min-[721px]:max-w-[min(58rem,calc((100cqh-7rem)*1.15+6rem))]"
            data-testid={testId}
        >
            <span aria-hidden="true" className="pointer-events-none col-start-2 row-start-1 select-none text-center font-[family-name:var(--app-font-display)] text-[clamp(1.5rem,3vw,3rem)] italic leading-none text-accent-strong" data-testid="matchup-vs">
                vs
            </span>
            {children}
        </div>
    );
}
