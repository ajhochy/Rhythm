import { type Config } from "./gen/types.gen.js";
export type ServerOptions = {
    hostname?: string;
    port?: number;
    signal?: AbortSignal;
    timeout?: number;
    cors?: string[];
    config?: Config;
    /** Private evaluation worker only: direct-child signal and awaited close. */
    evaluationOwnedShutdown?: boolean;
};
export type TuiOptions = {
    project?: string;
    model?: string;
    session?: string;
    agent?: string;
    signal?: AbortSignal;
    config?: Config;
};
export declare function createOpencodeServer(options?: ServerOptions): Promise<{
    url: string;
    close(): void;
    closeAsync?: () => Promise<void>;
    isAlive?: () => boolean;
}>;
export declare function createOpencodeTui(options?: TuiOptions): {
    close(): void;
};
