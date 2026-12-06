"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, tokens, ApiError, ensureMediaToken, signOut } from "@/lib/api";
import type { User } from "@/lib/types";

interface AuthState {
  user: User | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      if (tokens.access) {
        try {
          const me = await api.get<User>("/api/auth/me");
          // Have the media token before anything renders a cover or plays, so
          // media URLs never need to fall back to the access token.
          await ensureMediaToken();
          setUser(me);
        } catch (e) {
          // Only a definite "no such session/user" drops the tokens. A network
          // error or a 5xx (server restarting) must not sign the user out.
          if (e instanceof ApiError && (e.status === 401 || e.status === 404)) tokens.clear();
        }
      }
      setLoading(false);
    })();
  }, []);

  async function login(username: string, password: string) {
    const data = await api.post<{ accessToken: string; refreshToken: string; user: User }>(
      "/api/auth/login",
      { username, password },
    );
    await tokens.set(data.accessToken, data.refreshToken);
    setUser(data.user);
  }

  function logout() {
    void signOut().finally(() => {
      setUser(null);
      window.location.href = "/login";
    });
  }

  return (
    <AuthContext.Provider value={{ user, loading, login, logout }}>{children}</AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
