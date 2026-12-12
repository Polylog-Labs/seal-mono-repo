import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NavMenu } from "./NavMenu";
import { navigation } from "./navigation";

it("lists its pages alphabetically, so the grid reads left to right, top to bottom", () => {
  const more = ["gas", "aml", "status", "relayers"].map(
    (page) => navigation.find((item) => item.page === page)!,
  );
  const html = renderToStaticMarkup(
    <NavMenu
      pages={more}
      page="overview"
      incoming={0}
      navigate={() => {}}
      labelled
    />,
  );
  const order = [...html.matchAll(/data-page="([a-z]+)"/g)].map(
    ([, page]) => page,
  );
  expect(order).toEqual(["aml", "gas", "relayers", "status"]);
});
