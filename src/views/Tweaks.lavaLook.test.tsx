/* ============================================================
   Tweaks.lavaLook.test.tsx — o seletor "Visual" da Lava no painel:
   só aparece com a Lava escolhida, mostra as quatro variantes e
   escreve no store (e daí no signal que a cena lê).
   ============================================================ */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup, fireEvent, screen } from "@solidjs/testing-library";

vi.mock("../components/PlayerBar", () => ({
  playTrack: vi.fn(),
  playQueueUpcoming: vi.fn(),
}));

import { Tweaks } from "./Tweaks";
import { setTweaksOpen, tweaks, updateTweak, resetTweaks } from "../store/tweaks";
import { glLavaLook } from "../gl/meta";

afterEach(() => {
  cleanup();
  setTweaksOpen(false);
  resetTweaks();
});

describe("Tweaks: visual da Lava", () => {
  it("fora da Lava, o seletor não aparece", () => {
    updateTweak("bgEngine", "webgl");
    updateTweak("bgScene", "riso");
    render(() => <Tweaks />);
    setTweaksOpen(true);
    expect(screen.queryByRole("radiogroup", { name: "Visual" })).toBeNull();
  });

  it("com a Lava: quatro opções, Original marcada, a dica de avaliação", () => {
    updateTweak("bgEngine", "webgl");
    updateTweak("bgScene", "lava");
    render(() => <Tweaks />);
    setTweaksOpen(true);
    const grupo = screen.getByRole("radiogroup", { name: "Visual" });
    const botoes = Array.from(grupo.querySelectorAll("button"));
    expect(botoes.map((b) => b.textContent)).toEqual(["Original", "Vidro", "Contorno", "Fosca"]);
    expect(botoes[0].getAttribute("aria-checked")).toBe("true");
    expect(document.body.textContent).toContain("Variantes em avaliação.");
  });

  it("escolher uma variante grava no store e chega à cena", () => {
    updateTweak("bgEngine", "webgl");
    updateTweak("bgScene", "lava");
    render(() => <Tweaks />);
    setTweaksOpen(true);
    const grupo = screen.getByRole("radiogroup", { name: "Visual" });
    const vidro = Array.from(grupo.querySelectorAll("button")).find((b) => b.textContent === "Vidro")!;
    fireEvent.click(vidro);
    expect(tweaks().lavaLook).toBe("glass");
    expect(glLavaLook()).toBe("glass");
    expect(vidro.getAttribute("aria-checked")).toBe("true");
  });
});
