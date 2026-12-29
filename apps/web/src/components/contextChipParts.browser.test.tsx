import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { FileChip, ImageChipButton } from "./contextChipParts";

describe("FileChip", () => {
  it("keeps the upload status in its accessible label", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FileChip
          name="logo.svg"
          isVideo={false}
          error
          accessibleLabel="Retry upload for logo.svg"
          suffix="upload failed"
          tooltip="logo.svg"
          onOpen={() => {}}
        />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(screen.getByRole("button", { name: "Retry upload for logo.svg, upload failed" }))
      .toBeInTheDocument();
  });
});

describe("ImageChipButton", () => {
  it("keeps the upload status in its accessible label", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ImageChipButton name="photo.png" size="1 KB" suffix="upload failed" onClick={() => {}} />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(
        screen.getByRole("button", { name: "Image attachment, photo.png, 1 KB, upload failed" }),
      )
      .toBeInTheDocument();
  });
});
