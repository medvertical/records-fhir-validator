import axios, { type AxiosRequestConfig, type AxiosResponse } from 'axios';

export interface TerminologyHttpTransport {
  get<T = unknown>(url: string, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
  post<T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig): Promise<AxiosResponse<T>>;
}

// Call axios dynamically on each request so Vitest spies/mocks remain observable.
const defaultTransport: TerminologyHttpTransport = {
  get: <T = unknown>(url: string, config?: AxiosRequestConfig) => axios.get<T>(url, config),
  post: <T = unknown>(url: string, data?: unknown, config?: AxiosRequestConfig) => axios.post<T>(url, data, config),
};

let activeTransport: TerminologyHttpTransport | null = null;

export function setTerminologyHttpTransport(transport: TerminologyHttpTransport | null | undefined): void {
  activeTransport = transport ?? null;
}

export function getTerminologyHttpTransport(): TerminologyHttpTransport {
  return activeTransport ?? defaultTransport;
}
