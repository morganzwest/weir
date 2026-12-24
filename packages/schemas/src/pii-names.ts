// Word lists of the free-text personal data detector (D-268). Lower case. Pure data.
//
// GIVEN_NAMES: common given names of guests and staff in the UK and Nordic markets and of the
// travellers they host (British, Irish, Nordic, European, South Asian, Arabic, African, East Asian
// romanised). A capitalised word on this list is a name anywhere in free text.
// AMBIGUOUS_NAMES: given names that are also everyday words, months or places ("Will", "May",
// "Victoria"); they count as names only in a strong context (an honorific, "my name is", a
// sign-off, a "name" field).
// NOT_NAME_WORDS: capitalised words that never extend a name ("Hoxton Square", "Victoria Station",
// "Sarah Reception"), and are never a name on their own after an introduction. PLACE_WORDS, the
// places among them, also turn a given name before them into a place ("Charlotte Street").

const words = (text: string): ReadonlySet<string> =>
  new Set(
    text
      .split(/\s+/)
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean),
  );

export const GIVEN_NAMES = words(`
  aaliyah aaron abdul abdullah abigail abraham adam adebayo adeola adrian agnes ahmad ahmed aidan
  aiden aisha akash alan albert alberto alejandro aleksander alessandro alex alexander alexandra
  alexis alfie alfred ali alice alicia alison alistair amanda amara amelia amina amir amit amy ana
  anders andrea andreas andrew andy angela angus anika anil anita ann anna anne anneli annika
  anthony antoine antonio anya arjun arne arthur arvid asger ashley asif astrid aurora ava axel
  ayesha barbara barry bart beatrice beatriz becky benedict benjamin bente bernard beth bethany
  birgit birgitte bjorn björn bodil boris bradley brian bridget brigitte bruno caitlin callum
  camilla carl carla carlos carmen caroline carlotta casper catherine cecilia cecilie celine
  charles charlie charlotte chen chidi chiara chloe chris christina christine christopher ciara
  ciaran claire clara claudia colin connor conor craig cristina daisy damian dan daniel daniela
  danielle darren david deborah declan deepak denise dennis derek diana diego dimitri dominic
  donna dorothy duncan dylan edward eilidh elena eleanor eli elias elif elijah elin elisa
  elisabeth eliza elizabeth ella ellen ellie elsa emil emilia emily emma emmanuel enrique eric
  erik erika esben esme esther ethan eva evelyn ezra fatima felix fernando filip finn fiona
  francesca francesco francis frederik freya frida gabriel gabriela gareth gary gavin gemma
  george georgina gerald gillian giovanni giulia gordon graham gregory gunnar gustav hamza hana
  hannah hans harald harriet harry harvey hassan hayley heather heidi helen helena helga henrik
  henry hiroshi hugh hugo ian ibrahim ida imogen ines ingrid irene isaac isabel isabella isabelle
  isak isla ismail ivan jacob jacqueline jake james jamie jane janet janne jasmine jason
  javier jayden jeanette jennifer jens jeremy jesper jessica jim joan joanna joe johan johanna
  john jonas jonathan jorge jose josef joseph josephine joshua juan judith julia julian juliet
  julie justin kaj kamal karen karim karin karl kasper kate katherine kathleen katie katrine
  kayla keith kelly kenneth kerry kevin khadija kieran kim kirsten kirsty klaus kristian
  kristina kwame lars laura lauren leah lena leo leon leonardo lewis liam linda linnea lisa
  lise liv lotte louis louise lucas lucia lucy luis luka lukas luke lynn magnus mahmoud maja
  malik malte margaret margrethe maria mariam marie marina mario marion marta martin martina
  mary matilda matteo matthew matthias maya megan mehmet melanie melissa mette mia michael
  michaela michelle mikkel miriam mohamed mohammad mohammed molly monica morgan muhammad
  nadia naomi natalie natasha nathan neil nicholas nicola nicolai nicole niels nigel nikhil
  nikolaj nina noah noor nora nuno oliver olivia olga omar oscar oskar owen pablo pamela paolo
  patricia patrick paul paula pauline pedro peter petra philip philippa phoebe pia pierre pooja
  poppy priya rachel rafael rahul raj rajesh ramon rana rasmus rebecca richard rikke rita robert
  roberto robin rohan roisin roman rory rosa rosie ross ruth ryan saanvi sabrina sadia sahil
  salma samantha samir samuel sandra sanjay sara sarah sasha scarlett sean sebastian selma
  seren shannon sharon shaun sheila shirley shreya sian sigrid silvia simon simone siobhan sofia
  sofie sophia sophie stefan stephanie stephen steven stine susan susanne svend sven tamara
  tanya tara teresa theo theodore thomas tim timothy tobias tom tomas tommy tony tove tracy
  ulla ulrik usman valentina vanessa vera veronica victor vikram vincent wei wendy william
  xavier yasmin yusuf zainab zara zoe zofia
`);

export const AMBIGUOUS_NAMES = words(`
  al april art august autumn ben bill bo brook chase chelsea christian crystal dale dawn don drew
  earl eve faith florence frank gene georgia grace guy harmony heath holly hope hunter ivy jack
  jade jan jordan joy jun june king lily lincoln mark mason max may milan mo pat penny per ray rich river
  rob rose ruby sky summer sunny sydney victoria will
`);

/** Words after a given name that make it a place ("Charlotte Street", "the Elizabeth line"). */
export const PLACE_WORDS = words(`
  airport allé alle apartment apartments apt arrivals avenue ave bay beach block bridge
  building cafe café centre center close concierge corner court crescent desk
  drive east embankment entrance flat floor front garage garden gardens gate gade
  grove hall harbour heights hill hospital hotel house inn lane line lines
  lobby loft lounge market mews north office park parking parade place plads platform plaza port
  quay residence residences restaurant rise road room rooms row school square
  station street studio suite terrace tower town underground university vej view
  villa village walk way west wharf wing yard abbey arena castle cathedral church dock docks
  gallery museum palace stadium theatre theater
`);

export const NOT_NAME_WORDS: ReadonlySet<string> = new Set([
  ...PLACE_WORDS,
  ...words(`
    booking check checkout experience guest guests housekeeping maintenance manager reception
    service services support team
    monday tuesday wednesday thursday friday saturday sunday january february march april june
    july august september october november december
    hi hello hey dear thanks thank regards best cheers yes no ok okay please sorry morning
    afternoon evening night today tomorrow wifi wi-fi netflix airbnb uber london copenhagen
  `),
]);

/**
 * Everyday words that never extend a name or follow an introduction ("Thanks Sarah I will",
 * "my name is not"). Lower case.
 */
export const STOP_WORDS = words(`
  i i'm i'll i've i'd im a an the and but or so if then than we you he she they it its it's my our
  your his her their me us them is are was were be been am do does did can could would should
  shall must might not yes this that these those there here what when where which who whom whose
  why how please just also only very too all any some each every both either one two three four
  five six seven eight nine ten first second third next last new old good great nice lovely sorry
  to of in on at by for with about as into onto over under after before since until up down out
  off again once there's here's let let's hope thanks
`);

/** Words after which a capitalised word is a place, not a person ("St John's Wood"). */
export const PLACE_PREFIXES = words(`
  st st. saint san santa sankt the
`);

/** Words that end a message and are followed by the sender's name ("Thanks,\nSarah"). */
export const SIGN_OFFS = words(`
  thanks thank cheers regards best wishes sincerely love from yours warmly kindly mvh hilsen
`);

/** Words that start a name after them: honorifics (case-insensitive, optional full stop). */
export const HONORIFICS = words(`
  mr mrs ms miss mx dr prof sir dame lady lord herr frau fru hr mme mlle sr sra
`);

/** Lower-case surname particles kept inside a name ("van der Berg", "bin Salman"). */
export const NAME_PARTICLES = words(`
  van von de der den da di du le la al el bin ibn ter ten dos das del della
`);
