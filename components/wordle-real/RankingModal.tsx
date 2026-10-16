"use client";
import { Trophy } from "lucide-react";
import React from "react";

import Modal from "./Modal";
import Ranking from "./Ranking";

export default function RankingModal() {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        aria-label="Ver ranking de la liga"
        className="fixed right-4 bottom-4 z-20 flex h-12 w-12 cursor-pointer items-center justify-center rounded-full bg-black text-white shadow-2xl transition hover:scale-105 dark:bg-white dark:text-black"
      >
        <Trophy size={24} />
      </button>
      <Modal
        isOpen={open}
        onClose={() => setOpen(false)}
        title="Ranking de la liga"
      >
        <Ranking />
      </Modal>
    </>
  );
}
