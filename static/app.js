// Shared client behaviour.
document.documentElement.classList.add("ready");

/**
 * Ticks the deadline countdown in the top bar. The server renders the first
 * value, so the page is already correct before this runs.
 */
function startDeadlineCountdown() {
  const container = document.querySelector(".topbar-deadline");
  const label = document.querySelector("[data-deadline-label]");
  if (!container || !label) return;

  const deadline = new Date(container.dataset.deadline || "");
  if (Number.isNaN(deadline.getTime())) return;

  const format = (ms) => {
    if (ms <= 0) return "Deadline passed";
    const totalMinutes = Math.floor(ms / 60000);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) return "Deadline in " + days + "d " + hours + "h";
    if (hours > 0) return "Deadline in " + hours + "h " + minutes + "m";
    return "Deadline in " + minutes + "m";
  };

  const update = () => {
    const ms = deadline.getTime() - Date.now();
    label.textContent = format(ms);
    container.classList.toggle("is-urgent", ms > 0 && ms < 24 * 60 * 60 * 1000);
  };

  update();
  setInterval(update, 30000);
}

startDeadlineCountdown();
