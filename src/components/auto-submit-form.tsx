"use client";

/** A GET filter form that applies as soon as a dropdown is picked; typed boxes still wait for the submit button or Enter. */
export function AutoSubmitForm(props: Omit<React.ComponentProps<"form">, "onChange">) {
  return <form {...props} onChange={(e) => { if (e.target instanceof HTMLSelectElement) e.currentTarget.requestSubmit(); }} />;
}
